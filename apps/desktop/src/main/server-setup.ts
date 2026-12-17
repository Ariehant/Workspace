/**
 * "Set up a server on this computer" (Settings → Sync): the server and Postgres in Docker, at
 * http://localhost:PORT, from infra/docker-compose.local.yml. Docker's restart policy starts
 * them again with the computer.
 *
 * When this account can use Docker it runs `docker compose` itself. On Linux without that
 * (Docker missing, stopped, or root's only), infra/install.sh does it as root after the
 * person's password (pkexec): it installs or starts Docker, then starts the same stack. On
 * Windows, Docker Desktop has to be installed and running first; the dialog says so.
 *
 * The settings live in `<data dir>/server/.env`: the database password and SECRETS_KEY are
 * made once and kept, so setting up again (or after an upgrade) keeps the server's data.
 */
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { chmod, mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { join } from 'node:path';
import backupScript from '../../../../infra/backup.sh?raw';
import composeFile from '../../../../infra/docker-compose.local.yml?raw';
import installScript from '../../../../infra/install.sh?raw';
import restoreScript from '../../../../infra/restore.sh?raw';
import type { LocalServerInfo, LocalServerProgress, Result } from '../shared/ipc';

export const IMAGE_REPO = 'ghcr.io/ariehant/workspace-server';
const WINDOWS_DOCKER = 'C:\\Program Files\\Docker\\Docker\\resources\\bin\\docker.exe';
const PKEXEC = '/usr/bin/pkexec';
const FIRST_PORT = 3000;
/** How long the server may take to answer after starting (a first start migrates). */
const READY_TIMEOUT_MS = 180_000;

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

interface Run {
  code: number;
  /** The command wasn't found. */
  missing: boolean;
  output: string;
}

function run(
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
async function freePort(from: number): Promise<number> {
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

const lastLines = (output: string, n = 3) =>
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
    // Docker Desktop installed while the app was open: not on this process's PATH yet.
    if (result.missing && this.platform === 'win32' && existsSync(WINDOWS_DOCKER)) {
      this.docker = WINDOWS_DOCKER;
      result = await run(this.docker, ['version', '--format', '{{.Server.Version}}'], {
        timeoutMs: 20_000,
      });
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

  async check(): Promise<LocalServerInfo> {
    const version = await this.dockerVersion();
    const docker = version.code === 0 ? 'ready' : dockerState(version.output, version.missing);
    const canInstall = this.platform === 'linux' && docker !== 'ready' && existsSync(PKEXEC);
    const port = Number((await this.readEnv()).get('PORT')) || 0;
    return {
      docker,
      canInstall,
      url: port ? `http://localhost:${port}` : null,
      running: port ? await this.answers(port) : false,
    };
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

    emit({ step: 'start' });
    const started = await run(
      this.docker,
      [
        'compose',
        '--project-directory',
        dir,
        '-f',
        join(dir, 'docker-compose.yml'),
        '--env-file',
        this.envPath,
        'up',
        '-d',
        '--remove-orphans',
      ],
      { onLine: (detail) => emit({ step: 'start', detail }) },
    );
    if (started.code !== 0) {
      return `The server didn’t start:\n${lastLines(started.output)}`;
    }
    return null;
  }

  /** Linux, through pkexec: install.sh installs or starts Docker and starts the stack. */
  private async startAsRoot(port: number): Promise<string | null> {
    const { dir, emit, owner } = this.deps;
    emit({ step: 'docker', detail: 'Asking for your password to set up Docker…' });
    const args = [
      '/bin/bash',
      join(dir, 'setup', 'install.sh'),
      '--local',
      '--dir',
      dir,
      '--port',
      String(port),
      '--from',
      join(dir, 'setup'),
      ...(owner ? ['--owner', owner] : []),
    ];
    let step: LocalServerProgress['step'] = 'docker';
    const done = await run(PKEXEC, args, {
      onLine: (line) => {
        step = stepOf(line) ?? step;
        emit({ step, detail: line.replace(/^==> /, '') });
      },
    });
    // pkexec: 126, the password dialog was dismissed; 127, not allowed.
    if (done.code === 126 || done.code === 127) {
      return 'Setup needs your password to install Docker. Nothing was changed.';
    }
    if (done.code !== 0) return `The setup didn’t finish:\n${lastLines(done.output)}`;
    return null;
  }
}
