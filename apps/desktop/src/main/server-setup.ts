/**
 * "Set up a server on this computer" (Settings → Sync): the server and Postgres in Docker, at
 * http://localhost:PORT, from infra/docker-compose.local.yml. Docker's restart policy starts
 * them again with the computer.
 *
 * When this account can use Docker it runs `docker compose` itself. On Linux without that
 * (Docker missing, stopped, or root's only), infra/install.sh does it as root after the
 * person's password (pkexec): it installs or starts Docker, then starts the same stack. On
 * Windows, Docker Desktop has to be installed and running first; the dialog says so. On macOS
 * it has to be installed; the setup (or Start) opens it if it isn't running, and waits for it.
 *
 * The settings live in `<data dir>/server/.env`: the database password and SECRETS_KEY are
 * made once and kept, so setting up again (or after an upgrade) keeps the server's data.
 *
 * Once set up, it can be started, stopped and restarted (`control`), and whether it starts with
 * the computer changes Docker's restart policy (`setRestartPolicy`, RESTART_POLICY in .env).
 * Without Docker access these go through install.sh's `--action` as root, like the setup.
 *
 * Teammates over SSH (`setSsh`): infra/docker-compose.ssh.yml next to the compose file turns
 * the server's SSH gateway on and publishes it on SSH_LISTEN_PORT; the address teammates use
 * goes in .env (SSH_PUBLIC_HOST, SSH_PUBLIC_PORT). Every compose command adds that file when
 * it's there (install.sh too).
 */
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { chmod, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { join } from 'node:path';
import backupScript from '../../../../infra/backup.sh?raw';
import { keyBody, keyFromBody } from '@workspace/core';
import composeFile from '../../../../infra/docker-compose.local.yml?raw';
import sshComposeFile from '../../../../infra/docker-compose.ssh.yml?raw';
import installScript from '../../../../infra/install.sh?raw';
import restoreScript from '../../../../infra/restore.sh?raw';
import type { RelaySettings } from './relay-setup';
import type {
  LocalServerAction,
  LocalServerSsh,
  LocalServerInfo,
  LocalServerProgress,
  LocalServerState,
  Result,
} from '../shared/ipc';

export const IMAGE_REPO = 'ghcr.io/ariehant/workspace-server';
const WINDOWS_DOCKER = 'C:\\Program Files\\Docker\\Docker\\resources\\bin\\docker.exe';
const PKEXEC = '/usr/bin/pkexec';
/** Docker Desktop for Mac, and the docker command inside it. */
const MAC_DOCKER_APP = '/Applications/Docker.app';
const MAC_DOCKER = `${MAC_DOCKER_APP}/Contents/Resources/bin/docker`;
const FIRST_PORT = 3000;
/** How long the server may take to answer after starting (a first start migrates). */
const READY_TIMEOUT_MS = 180_000;
/** Up this long without answering: something's wrong (its log says what). */
export const UNHEALTHY_AFTER_MS = 180_000;

// --- Settings (pure; unit-tested) -------------------------------------------------------

/** `.env` as name → value (the last one wins, as in Compose). */
export function parseEnv(text: string): Map<string, string> {
  const env = new Map<string, string>();
  for (const line of text.split(/\r?\n/)) {
    const match = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(line.trim());
    if (match?.[1]) env.set(match[1], match[2] ?? '');
  }
  return env;
}

export function formatEnv(env: Map<string, string>): string {
  return [...env].map(([name, value]) => `${name}=${value}`).join('\n') + '\n';
}

/** A random value for a password or key: 40 letters and digits. */
export function secret(): string {
  return randomBytes(48).toString('base64').replace(/[+/=]/g, '').slice(0, 40);
}

/** The settings to run with: what's there kept, what's missing made. */
export function settingsFor(
  existing: Map<string, string>,
  port: number,
  image: string,
  makeSecret: () => string = secret,
): Map<string, string> {
  const env = new Map(existing);
  if (!env.get('POSTGRES_PASSWORD')) env.set('POSTGRES_PASSWORD', makeSecret());
  if (!env.get('SECRETS_KEY')) env.set('SECRETS_KEY', makeSecret());
  if (!env.get('SIGNUP')) env.set('SIGNUP', 'invite');
  if (!/^\d{2,5}$/.test(env.get('PORT') ?? '')) env.set('PORT', String(port));
  if (!env.get('SERVER_IMAGE')) env.set('SERVER_IMAGE', image);
  return env;
}

/**
 * The server images to try, in order: the one used before, this app's version (a release
 * has one), the newest release, the newest build of main.
 */
export function imageCandidates(version: string, current?: string): string[] {
  const release = /^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/.test(version);
  const list = [
    current,
    release ? `${IMAGE_REPO}:${version}` : undefined,
    `${IMAGE_REPO}:latest`,
    `${IMAGE_REPO}:main`,
  ];
  return [...new Set(list.filter((image): image is string => !!image))];
}

/** What `docker version` failing says about Docker. */
export function dockerState(
  output: string,
  missing: boolean,
): Exclude<LocalServerInfo['docker'], 'ready'> {
  if (missing) return 'missing';
  return /permission denied/i.test(output) ? 'no-access' : 'not-running';
}

/**
 * `docker compose ps --format json`: one object per line (newer Compose) or an array (older),
 * as service → state ("running", "exited", "restarting"…).
 */
export function parsePs(output: string): Map<string, string> {
  const states = new Map<string, string>();
  const text = output.trim();
  if (!text) return states;
  let items: unknown[];
  try {
    const parsed: unknown = JSON.parse(text);
    items = Array.isArray(parsed) ? parsed : [parsed];
  } catch {
    items = text.split(/\r?\n/).flatMap((line) => {
      try {
        return [JSON.parse(line) as unknown];
      } catch {
        return [];
      }
    });
  }
  for (const item of items) {
    const { Service, State } = (item ?? {}) as { Service?: unknown; State?: unknown };
    if (typeof Service === 'string' && typeof State === 'string') states.set(Service, State);
  }
  return states;
}

/**
 * What the server is doing: it answers (running); its container is up but it doesn't answer
 * yet (starting), or hasn't for `UNHEALTHY_AFTER_MS` (unhealthy); or it's stopped.
 */
export function serverState(
  answers: boolean,
  container: string | undefined,
  upSince: number | null,
  now: number,
): Exclude<LocalServerState, 'not-set-up'> {
  if (answers) return 'running';
  if (container !== 'running' && container !== 'restarting') return 'stopped';
  return upSince !== null && now - upSince >= UNHEALTHY_AFTER_MS ? 'unhealthy' : 'starting';
}

/** Docker's restart policy for "start with the computer". */
/** Where the SSH gateway listens on this computer unless chosen otherwise. */
export const DEFAULT_SSH_PORT = 2222;

/** What's wrong with teammates-over-SSH settings, or null. */
export function sshProblem(ssh: LocalServerSsh): string | null {
  const port = (n: number) => Number.isInteger(n) && n >= 1 && n <= 65535;
  if (!port(ssh.listenPort)) return 'The port on this computer must be a number from 1 to 65535.';
  if (!port(ssh.publicPort)) return 'The port teammates use must be a number from 1 to 65535.';
  const host = ssh.publicHost.trim();
  if (host && (!/^[A-Za-z0-9.:[\]-]{1,253}$/.test(host) || host.startsWith('-'))) {
    return 'The address teammates use must be a host name or IP address.';
  }
  return null;
}

/** The VPS relay's settings in .env (`SSH_RELAY_KEY`s are OpenSSH keys' base64 bodies). */
export const RELAY_KEYS = [
  'SSH_RELAY_ID',
  'SSH_RELAY_HOST',
  'SSH_RELAY_PORT',
  'SSH_RELAY_USER',
  'SSH_RELAY_FINGERPRINT',
  'SSH_RELAY_REMOTE_PORT',
  'SSH_RELAY_KEY',
  'SSH_RELAY_JOIN_KEY',
];

export const restartPolicy = (withComputer: boolean) => (withComputer ? 'unless-stopped' : 'no');

/** The step an install.sh line starts (its `==> ` lines). */
export function stepOf(line: string): LocalServerProgress['step'] | null {
  if (!line.startsWith('==> ')) return null;
  if (/docker/i.test(line)) return 'docker';
  if (/download/i.test(line)) return 'download';
  if (/start/i.test(line)) return 'start';
  if (/wait/i.test(line)) return 'ready';
  return null;
}

// --- Running things ---------------------------------------------------------------------

export interface Run {
  code: number;
  /** The command wasn't found. */
  missing: boolean;
  output: string;
}

export function run(
  command: string,
  args: string[],
  options: { onLine?(line: string): void; timeoutMs?: number } = {},
): Promise<Run> {
  return new Promise((resolve) => {
    let output = '';
    let child;
    try {
      child = spawn(command, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch {
      resolve({ code: -1, missing: true, output: '' });
      return;
    }
    const timer = options.timeoutMs ? setTimeout(() => child.kill(), options.timeoutMs) : undefined;
    let partial = '';
    const take = (chunk: Buffer) => {
      const text = chunk.toString();
      output = (output + text).slice(-20_000);
      const lines = (partial + text).split(/[\r\n]+/);
      partial = lines.pop() ?? '';
      for (const line of lines) if (line.trim()) options.onLine?.(line.trim());
    };
    child.stdout.on('data', take);
    child.stderr.on('data', take);
    child.on('error', (error: NodeJS.ErrnoException) => {
      clearTimeout(timer);
      resolve({ code: -1, missing: error.code === 'ENOENT', output: output + error.message });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (partial.trim()) options.onLine?.(partial.trim());
      resolve({ code: code ?? -1, missing: false, output });
    });
  });
}

/** The first port from `from` that nothing on 127.0.0.1 listens on. */
export async function freePort(from: number): Promise<number> {
  for (let port = from; port < from + 50; port++) {
    const free = await new Promise<boolean>((resolve) => {
      const server = createServer();
      server.once('error', () => resolve(false));
      server.listen(port, '127.0.0.1', () => server.close(() => resolve(true)));
    });
    if (free) return port;
  }
  throw new Error(`No free port from ${from}`);
}

export const lastLines = (output: string, n = 3) =>
  output
    .split(/[\r\n]+/)
    .map((line) => line.trim())
    .filter(Boolean)
    .slice(-n)
    .join('\n');

// --- The service ------------------------------------------------------------------------

export interface LocalServerDeps {
  /** Where the settings and compose file go. */
  dir: string;
  /** This app's version (a release's server image has the same). */
  version: string;
  emit(progress: LocalServerProgress): void;
  /** The docker command (WORKSPACE_DOCKER; else `docker`, or Docker Desktop's on Windows). */
  docker?: string;
  platform?: NodeJS.Platform;
  /** The user (uid:gid) who gets the settings folder back after a setup as root. */
  owner?: string;
}

export class LocalServer {
  private docker: string;
  private readonly platform: NodeJS.Platform;
  private busy: Promise<Result<{ url: string }>> | null = null;
  private controlling: Promise<Result> | null = null;
  /** When the server was first seen up but not answering (null: it answers, or is down). */
  private upSince: number | null = null;

  constructor(private readonly deps: LocalServerDeps) {
    this.docker = deps.docker || 'docker';
    this.platform = deps.platform ?? process.platform;
  }

  private get envPath() {
    return join(this.deps.dir, '.env');
  }

  private async readEnv(): Promise<Map<string, string>> {
    return parseEnv(await readFile(this.envPath, 'utf8').catch(() => ''));
  }

  private async writeEnv(env: Map<string, string>) {
    const next = `${this.envPath}.new`;
    await writeFile(next, formatEnv(env), { mode: 0o600 });
    await rename(next, this.envPath);
  }

  private async dockerVersion(): Promise<Run> {
    let result = await run(this.docker, ['version', '--format', '{{.Server.Version}}'], {
      timeoutMs: 20_000,
    });
    // Docker Desktop installed while the app was open (Windows), or not on the PATH a Mac app
    // started from the Finder gets.
    const desktopDocker =
      this.platform === 'win32' ? WINDOWS_DOCKER : this.platform === 'darwin' ? MAC_DOCKER : null;
    if (result.missing && desktopDocker && existsSync(desktopDocker)) {
      this.docker = desktopDocker;
      result = await run(this.docker, ['version', '--format', '{{.Server.Version}}'], {
        timeoutMs: 20_000,
      });
    }
    return result;
  }

  /**
   * macOS: open Docker Desktop when it's installed but not running, and wait (up to two
   * minutes) until its engine answers. The version check again, whatever happened.
   */
  private async startDockerDesktop(version: Run): Promise<Run> {
    if (this.platform !== 'darwin' || version.code === 0 || !existsSync(MAC_DOCKER_APP)) {
      return version;
    }
    if (dockerState(version.output, version.missing) !== 'not-running') return version;
    await run('/usr/bin/open', ['-g', '-a', 'Docker'], { timeoutMs: 20_000 });
    const until = Date.now() + 120_000;
    let result = version;
    while (Date.now() < until) {
      await new Promise((resolve) => setTimeout(resolve, 3000));
      result = await this.dockerVersion();
      if (result.code === 0) break;
    }
    return result;
  }

  private async answers(port: number): Promise<boolean> {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/api/ready`, {
        signal: AbortSignal.timeout(3000),
      });
      return response.ok;
    } catch {
      return false;
    }
  }

  /** Set up here before (its settings are there). */
  async isSetUp(): Promise<boolean> {
    return Number((await this.readEnv()).get('PORT')) > 0;
  }

  async check(): Promise<LocalServerInfo> {
    const version = await this.dockerVersion();
    const docker = version.code === 0 ? 'ready' : dockerState(version.output, version.missing);
    const canInstall = this.platform === 'linux' && docker !== 'ready' && existsSync(PKEXEC);
    const port = Number((await this.readEnv()).get('PORT')) || 0;
    const url = port ? `http://localhost:${port}` : null;
    if (!port) {
      return { docker, canInstall, url, running: false, state: 'not-set-up', detail: null };
    }
    const answers = await this.answers(port);
    let state: LocalServerState = answers ? 'running' : 'stopped';
    let detail: string | null = null;
    if (!answers && docker === 'ready') {
      const ps = await this.compose(['ps', '--all', '--format', 'json'], { timeoutMs: 20_000 });
      const container = ps.code === 0 ? parsePs(ps.output).get('server') : undefined;
      const up = container === 'running' || container === 'restarting';
      if (!up) this.upSince = null;
      else this.upSince ??= Date.now();
      state = serverState(false, container, this.upSince, Date.now());
      if (state === 'unhealthy') {
        const logs = await this.compose(['logs', '--no-color', '--tail', '20', 'server'], {
          timeoutMs: 20_000,
        });
        detail = lastLines(logs.output, 5) || null;
      }
    } else {
      if (answers) this.upSince = null;
      // Without Docker access its container can't be seen: it doesn't answer, so "stopped".
      if (!answers && docker === 'not-running') detail = 'Docker isn’t running.';
    }
    return { docker, canInstall, url, running: answers, state, detail };
  }

  /** `docker compose` on this server's files. */
  private compose(args: string[], options: Parameters<typeof run>[2] = {}): Promise<Run> {
    const { dir } = this.deps;
    return run(
      this.docker,
      [
        'compose',
        '--project-directory',
        dir,
        '-f',
        join(dir, 'docker-compose.yml'),
        ...(existsSync(this.sshPath) ? ['-f', this.sshPath] : []),
        '--env-file',
        this.envPath,
        ...args,
      ],
      options,
    );
  }

  /** Teammates over SSH: the gateway's compose file, there while it's on. */
  private get sshPath() {
    return join(this.deps.dir, 'docker-compose.ssh.yml');
  }

  /** Whether teammates can reach it over SSH, and the ports and address they use. */
  async ssh(): Promise<LocalServerSsh> {
    const env = await this.readEnv();
    const listenPort = Number(env.get('SSH_LISTEN_PORT')) || DEFAULT_SSH_PORT;
    return {
      // Only through the relay, the gateway runs with its port kept off the network.
      enabled: existsSync(this.sshPath) && env.get('SSH_BIND') !== '127.0.0.1',
      listenPort,
      publicHost: env.get('SSH_PUBLIC_HOST') ?? '',
      publicPort: Number(env.get('SSH_PUBLIC_PORT')) || listenPort,
    };
  }

  /** The VPS relay the server keeps up (null: none). */
  async relay(): Promise<RelaySettings | null> {
    const env = await this.readEnv();
    const host = env.get('SSH_RELAY_HOST');
    const key = env.get('SSH_RELAY_KEY');
    const joinKey = env.get('SSH_RELAY_JOIN_KEY');
    if (!host || !key || !joinKey) return null;
    return {
      id: env.get('SSH_RELAY_ID') ?? '',
      host,
      port: Number(env.get('SSH_RELAY_PORT')) || 22,
      user: env.get('SSH_RELAY_USER') ?? '',
      fingerprint: env.get('SSH_RELAY_FINGERPRINT') ?? '',
      remotePort: Number(env.get('SSH_RELAY_REMOTE_PORT')) || 0,
      key: keyFromBody(key),
      joinKey: keyFromBody(joinKey),
    };
  }

  /**
   * Turn teammates over SSH (straight to this computer) on or off, with its ports and address
   * (.env and the gateway's compose file). A running server takes it at once (`applied`); a
   * stopped one when it starts.
   */
  async setSsh(next: LocalServerSsh): Promise<Result<{ applied: boolean }>> {
    const problem = sshProblem(next);
    if (problem) return { error: problem };
    if (this.busy) return { error: 'The server is being set up; try again in a moment.' };
    if (!(await this.isSetUp())) return { error: 'Set up the server on this computer first.' };
    const env = await this.readEnv();
    if (next.enabled && Number(env.get('PORT')) === next.listenPort) {
      return { error: 'That port is the server’s own; choose another one.' };
    }
    env.set('SSH_LISTEN_PORT', String(next.listenPort));
    if (next.publicHost.trim()) env.set('SSH_PUBLIC_HOST', next.publicHost.trim());
    else env.delete('SSH_PUBLIC_HOST');
    env.set('SSH_PUBLIC_PORT', String(next.publicPort));
    return this.applySsh(env, next.enabled);
  }

  /** Keep a VPS relay up (its settings from `setUpRelay`), or none. */
  async setRelay(relay: RelaySettings | null): Promise<Result<{ applied: boolean }>> {
    if (this.busy) return { error: 'The server is being set up; try again in a moment.' };
    if (!(await this.isSetUp())) return { error: 'Set up the server on this computer first.' };
    const direct = (await this.ssh()).enabled;
    const env = await this.readEnv();
    for (const name of RELAY_KEYS) env.delete(name);
    if (relay) {
      env.set('SSH_RELAY_ID', relay.id);
      env.set('SSH_RELAY_HOST', relay.host);
      env.set('SSH_RELAY_PORT', String(relay.port));
      env.set('SSH_RELAY_USER', relay.user);
      env.set('SSH_RELAY_FINGERPRINT', relay.fingerprint);
      env.set('SSH_RELAY_REMOTE_PORT', String(relay.remotePort));
      env.set('SSH_RELAY_KEY', keyBody(relay.key));
      env.set('SSH_RELAY_JOIN_KEY', keyBody(relay.joinKey));
    }
    return this.applySsh(env, direct);
  }

  /**
   * Write the settings and the gateway's compose file (there while teammates reach it either
   * way; its port published only for direct ones), then recreate a running server with them.
   */
  private async applySsh(
    env: Map<string, string>,
    direct: boolean,
  ): Promise<Result<{ applied: boolean }>> {
    const relay = !!env.get('SSH_RELAY_HOST');
    if (direct || !relay) env.delete('SSH_BIND');
    else env.set('SSH_BIND', '127.0.0.1');
    await this.writeEnv(env);
    if (direct || relay) await writeFile(this.sshPath, sshComposeFile, { mode: 0o644 });
    else await rm(this.sshPath, { force: true });
    // Only a server that runs now is recreated with it; a stopped one takes it when it starts.
    const info = await this.check();
    if (info.state === 'stopped' || info.state === 'not-set-up') return { ok: { applied: false } };
    if (info.docker === 'ready') {
      await this.writeComposeFile();
      const done = await this.compose(['up', '-d', '--remove-orphans']);
      if (done.code !== 0) {
        return { error: `Docker couldn’t apply it:\n${lastLines(done.output)}` };
      }
    } else if (this.platform === 'linux' && existsSync(PKEXEC)) {
      const failed = await this.asRoot(['--action', 'apply']);
      if (failed) return { error: failed };
    } else {
      return { ok: { applied: false } };
    }
    this.upSince = Date.now();
    return { ok: { applied: true } };
  }

  /**
   * Start, stop or restart the server set up here (one at a time). It returns once Docker has
   * done it; a started server answers a little later (`check` says "starting" until then).
   */
  control(action: LocalServerAction): Promise<Result> {
    this.controlling ??= this.runControl(action).finally(() => {
      this.controlling = null;
    });
    return this.controlling;
  }

  private async runControl(action: LocalServerAction): Promise<Result> {
    if (this.busy) return { error: 'The server is being set up; try again in a moment.' };
    if (!(await this.isSetUp())) return { error: 'No server is set up on this computer.' };
    let version = await this.dockerVersion();
    if (action !== 'stop') version = await this.startDockerDesktop(version);
    const docker = version.code === 0 ? 'ready' : dockerState(version.output, version.missing);
    if (docker === 'ready') {
      // The newest compose file (it reads RESTART_POLICY); the settings stay in .env.
      await this.writeComposeFile();
      let done: Run;
      if (action === 'stop') {
        done = await this.compose(['stop']);
      } else if (action === 'restart') {
        const ps = await this.compose(['ps', '--all', '--format', 'json']);
        done =
          ps.code === 0 && parsePs(ps.output).size > 0
            ? await this.compose(['restart'])
            : await this.compose(['up', '-d', '--remove-orphans']);
      } else {
        done = await this.compose(['up', '-d', '--remove-orphans']);
      }
      if (done.code !== 0)
        return { error: `Docker couldn’t ${action} it:\n${lastLines(done.output)}` };
    } else if (this.platform === 'linux' && existsSync(PKEXEC)) {
      const failed = await this.asRoot(['--action', action]);
      if (failed) return { error: failed };
    } else {
      return {
        error:
          docker === 'missing'
            ? 'Docker isn’t installed on this computer.'
            : 'Docker isn’t running. Start Docker Desktop, then try again.',
      };
    }
    this.upSince = action === 'stop' ? null : Date.now();
    return { ok: true };
  }

  /**
   * Whether it starts with the computer: RESTART_POLICY in .env, and the running containers'
   * policy at once when this account can use Docker (else it applies at the next start).
   */
  async setRestartPolicy(withComputer: boolean): Promise<Result<{ applied: boolean }>> {
    if (!(await this.isSetUp())) return { ok: { applied: false } };
    const env = await this.readEnv();
    env.set('RESTART_POLICY', restartPolicy(withComputer));
    await this.writeEnv(env);
    const version = await this.dockerVersion();
    if (version.code !== 0) return { ok: { applied: false } };
    await this.writeComposeFile();
    const ids = await this.compose(['ps', '--all', '-q']);
    const containers = ids.output.split(/\s+/).filter((id) => /^[0-9a-f]{12,64}$/.test(id));
    if (ids.code !== 0 || containers.length === 0) return { ok: { applied: false } };
    const updated = await run(this.docker, [
      'update',
      `--restart=${restartPolicy(withComputer)}`,
      ...containers,
    ]);
    if (updated.code !== 0) {
      return { error: `Docker couldn’t change it:\n${lastLines(updated.output)}` };
    }
    return { ok: { applied: true } };
  }

  /** The compose file this version brings, where Docker reads it (kept if it can't be written). */
  private async writeComposeFile() {
    await writeFile(join(this.deps.dir, 'docker-compose.yml'), composeFile).catch(() => {});
    if (existsSync(this.sshPath)) await writeFile(this.sshPath, sshComposeFile).catch(() => {});
  }

  /** Set the server up, or start it again (one at a time). */
  setup(): Promise<Result<{ url: string }>> {
    this.busy ??= this.runSetup().finally(() => {
      this.busy = null;
    });
    return this.busy;
  }

  private async runSetup(): Promise<Result<{ url: string }>> {
    const { dir, emit } = this.deps;
    emit({ step: 'docker' });
    await this.startDockerDesktop(await this.dockerVersion());
    const info = await this.check();
    if (info.docker !== 'ready' && !info.canInstall) {
      return {
        error:
          info.docker === 'missing'
            ? 'Docker isn’t installed on this computer.'
            : 'Docker isn’t running. Start Docker Desktop, then try again.',
      };
    }

    // The files: the compose file and scripts (for backups, and the setup as root).
    const setupDir = join(dir, 'setup');
    await mkdir(setupDir, { recursive: true });
    const files: [string, string, number][] = [
      ['docker-compose.local.yml', composeFile, 0o644],
      ['install.sh', installScript, 0o755],
      ['backup.sh', backupScript, 0o755],
      ['restore.sh', restoreScript, 0o755],
    ];
    for (const [name, text, mode] of files) {
      await writeFile(join(setupDir, name), text, { mode });
      await chmod(join(setupDir, name), mode);
    }
    const existing = await this.readEnv();
    const candidates = imageCandidates(this.deps.version, existing.get('SERVER_IMAGE'));
    const env = settingsFor(
      existing,
      existing.get('PORT') ? 0 : await freePort(FIRST_PORT),
      candidates[0] ?? `${IMAGE_REPO}:latest`,
    );
    await this.writeEnv(env);
    const port = Number(env.get('PORT'));

    if (info.docker === 'ready') {
      const failed = await this.startWithDocker(env, candidates);
      if (failed) return { error: failed };
    } else {
      const failed = await this.startAsRoot(port);
      if (failed) return { error: failed };
    }

    emit({ step: 'ready' });
    const until = Date.now() + READY_TIMEOUT_MS;
    while (Date.now() < until) {
      if (await this.answers(port)) return { ok: { url: `http://localhost:${port}` } };
      await new Promise((resolve) => setTimeout(resolve, 1500));
    }
    return {
      error: `The server started but doesn’t answer at http://localhost:${port}. See its log: docker compose -p workspace-local logs server`,
    };
  }

  /** As this account: pull the image, then `docker compose up`. An error message, or null. */
  private async startWithDocker(
    env: Map<string, string>,
    candidates: string[],
  ): Promise<string | null> {
    const { dir, emit } = this.deps;
    emit({ step: 'download' });
    let image: string | null = null;
    for (const candidate of candidates) {
      const pulled = await run(this.docker, ['pull', candidate], {
        onLine: (detail) => emit({ step: 'download', detail }),
      });
      // Offline, an image downloaded before will do.
      if (
        pulled.code === 0 ||
        (await run(this.docker, ['image', 'inspect', candidate])).code === 0
      ) {
        image = candidate;
        break;
      }
    }
    if (!image)
      return 'Couldn’t download the server. Check the internet connection, then try again.';
    env.set('SERVER_IMAGE', image);
    await this.writeEnv(env);
    for (const name of ['backup.sh', 'restore.sh']) {
      await writeFile(join(dir, name), await readFile(join(dir, 'setup', name)), { mode: 0o755 });
    }
    await writeFile(
      join(dir, 'docker-compose.yml'),
      await readFile(join(dir, 'setup', 'docker-compose.local.yml')),
    );

    if (existsSync(this.sshPath)) await writeFile(this.sshPath, sshComposeFile);

    emit({ step: 'start' });
    const started = await this.compose(['up', '-d', '--remove-orphans'], {
      onLine: (detail) => emit({ step: 'start', detail }),
    });
    if (started.code !== 0) {
      return `The server didn’t start:\n${lastLines(started.output)}`;
    }
    return null;
  }

  /** Linux, through pkexec: install.sh installs or starts Docker and starts the stack. */
  private async startAsRoot(port: number): Promise<string | null> {
    const { dir, emit } = this.deps;
    emit({ step: 'docker', detail: 'Asking for your password to set up Docker…' });
    let step: LocalServerProgress['step'] = 'docker';
    return this.asRoot(['--port', String(port), '--from', join(dir, 'setup')], (line) => {
      step = stepOf(line) ?? step;
      emit({ step, detail: line.replace(/^==> /, '') });
    });
  }

  /** install.sh --local as root (pkexec asks for the password each time). An error, or null. */
  private async asRoot(args: string[], onLine?: (line: string) => void): Promise<string | null> {
    const { dir, owner } = this.deps;
    const script = join(dir, 'setup', 'install.sh');
    // This version's script (with --action), next to the files the setup left.
    await mkdir(join(dir, 'setup'), { recursive: true });
    await writeFile(script, installScript, { mode: 0o755 }).catch(() => {});
    const action = args.includes('--action');
    const done = await run(
      PKEXEC,
      ['/bin/bash', script, '--local', '--dir', dir, ...args, ...(owner ? ['--owner', owner] : [])],
      { onLine },
    );
    // pkexec: 126, the password dialog was dismissed; 127, not allowed.
    if (done.code === 126 || done.code === 127) {
      return action
        ? 'This needs your password (this account can’t use Docker). Nothing was changed.'
        : 'Setup needs your password to install Docker. Nothing was changed.';
    }
    if (done.code !== 0) {
      return action
        ? `It didn’t work:\n${lastLines(done.output)}`
        : `The setup didn’t finish:\n${lastLines(done.output)}`;
    }
    return null;
  }
}
