/**
 * "Set up a server on this computer" without Docker (Windows and macOS): the server runs as a
 * program of the app's own, next to a PostgreSQL that the app downloads the first time
 * (postgres-builds.ts, checked against a pinned hash) and keeps in its data folder. No
 * installer, no password prompt, nothing else to install.
 *
 * Everything lives in `<data dir>/server`:
 * - `.env`: the settings (the same names the Docker setup uses, plus `ENGINE=builtin`);
 * - `pg/<version>/`: PostgreSQL's programs; `database/`: its data; `files/`: uploads;
 * - `server.log` and `database.log`.
 *
 * The server runs while the app does (in the tray once its windows close): it starts when the
 * app opens if it should ("Start with the computer" also opens the app at login), and it and
 * its database stop when the app quits. A server that stops by itself is started again, a few
 * times. A Stop by hand is kept until a Start (like Docker's `unless-stopped`).
 */
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import {
  appendFile,
  copyFile,
  mkdir,
  open,
  readFile,
  readdir,
  rename,
  rm,
  stat,
  truncate,
  writeFile,
} from 'node:fs/promises';
import { join } from 'node:path';
import { keyBody, keyFromBody } from '@workspace/core';
import { postgresBuild, POSTGRES_VERSION, type PostgresBuild } from './postgres-builds';
import type { RelaySettings } from './relay-setup';
import {
  DEFAULT_SSH_PORT,
  RELAY_KEYS,
  formatEnv,
  freePort,
  lastLines,
  parseEnv,
  restartPolicy,
  secret,
  serverState,
  sshProblem,
} from './server-setup';
import { extractTgz, hydrateLinks } from './tgz';
import type {
  LocalServerAction,
  LocalServerInfo,
  LocalServerProgress,
  LocalServerSsh,
  Result,
} from '../shared/ipc';

const FIRST_PORT = 3000;
const FIRST_DB_PORT = 54_320;
/** How long the server may take to answer after starting (a first start migrates). */
const READY_TIMEOUT_MS = 180_000;
/** How long a server asked to stop may take before it's ended. */
const STOP_TIMEOUT_MS = 15_000;
/** A server that stops by itself is started again this many times in ten minutes. */
const RESTARTS = 5;
const LOG_LIMIT = 5 * 1024 * 1024;
/** A download that receives nothing for this long is given up. */
const STALL_MS = 60_000;
/** The database the server uses (the one initdb makes). */
const DB_USER = 'workspace';
const DB_NAME = 'postgres';

// --- Which setup ------------------------------------------------------------------------

/**
 * How the server on this computer runs: in Docker on Linux, and on a Mac or Windows PC that
 * was set up with Docker before (its `.env` names a server image); built in otherwise.
 * WORKSPACE_SERVER_ENGINE (docker or builtin) decides instead, for tests.
 */
export function serverEngine(
  platform: NodeJS.Platform,
  envText: string,
  override?: string,
): 'docker' | 'builtin' {
  if (override === 'docker' || override === 'builtin') return override;
  if (platform === 'linux') return 'docker';
  const env = parseEnv(envText);
  if (env.get('SERVER_IMAGE') && env.get('ENGINE') !== 'builtin') return 'docker';
  return 'builtin';
}

// --- Pure helpers (unit-tested) ---------------------------------------------------------

/** The settings to run with: what's there kept, what's missing made. */
export function builtinSettings(
  existing: Map<string, string>,
  port: number,
  dbPort: number,
  makeSecret: () => string = secret,
): Map<string, string> {
  const env = new Map(existing);
  env.set('ENGINE', 'builtin');
  if (!env.get('POSTGRES_PASSWORD')) env.set('POSTGRES_PASSWORD', makeSecret());
  if (!env.get('SECRETS_KEY')) env.set('SECRETS_KEY', makeSecret());
  if (!env.get('SIGNUP')) env.set('SIGNUP', 'invite');
  if (!/^\d{2,5}$/.test(env.get('PORT') ?? '')) env.set('PORT', String(port));
  if (!/^\d{2,5}$/.test(env.get('DB_PORT') ?? '')) env.set('DB_PORT', String(dbPort));
  return env;
}

/** Names in `.env` that are this app's own, not the server's. */
const APP_KEYS = new Set([
  'ENGINE',
  'DB_PORT',
  'DB_LOCALE',
  'POSTGRES_PASSWORD',
  'RESTART_POLICY',
  'STOPPED',
  'SSH_ON',
  'SSH_BIND',
  'SSH_LISTEN_PORT',
  'SSH_RELAY_ID',
]);

/** The server program's environment, from the settings. */
export function serverEnvironment(
  env: Map<string, string>,
  paths: { files: string; web: string | null },
): Record<string, string> {
  const out: Record<string, string> = {};
  // Anything else set in .env (SMTP_URL, say) reaches the server, as in the Docker setup.
  for (const [name, value] of env) if (!APP_KEYS.has(name)) out[name] = value;
  const port = env.get('PORT') ?? String(FIRST_PORT);
  const password = encodeURIComponent(env.get('POSTGRES_PASSWORD') ?? '');
  Object.assign(out, {
    NODE_ENV: 'production',
    HOST: '127.0.0.1',
    PORT: port,
    PUBLIC_URL: `http://localhost:${port}`,
    DATABASE_URL: `postgres://${DB_USER}:${password}@127.0.0.1:${env.get('DB_PORT')}/${DB_NAME}`,
    FILES_DRIVER: 'fs',
    FILES_DIR: paths.files,
    SIGNUP: env.get('SIGNUP') || 'invite',
    MAX_FILE_MB: env.get('MAX_FILE_MB') || '512',
    LOG_LEVEL: env.get('LOG_LEVEL') || 'info',
    TRUST_PROXY: 'false',
    // The gateway in the server itself (sshgate is in the Docker image only).
    SSH_GATEWAY: 'js',
  });
  if (paths.web) out.WEB_DIR = paths.web;
  if (env.get('SSH_ON') === 'true') {
    const listen = env.get('SSH_LISTEN_PORT') || String(DEFAULT_SSH_PORT);
    out.SSH_PORT = listen;
    // Through the relay only, the gateway listens on this computer alone.
    out.SSH_HOST = env.get('SSH_BIND') || '0.0.0.0';
    out.SSH_PUBLIC_PORT = env.get('SSH_PUBLIC_PORT') || listen;
  } else {
    for (const name of [...RELAY_KEYS, 'SSH_PUBLIC_HOST', 'SSH_PUBLIC_PORT']) delete out[name];
  }
  return out;
}

/** The lines postgresql.conf includes: this computer only, on the chosen port. */
export function databaseConf(port: number): string {
  return [
    "listen_addresses = '127.0.0.1'",
    `port = ${port}`,
    // TCP only: no socket file in /tmp (macOS) to clash with another PostgreSQL's.
    "unix_socket_directories = ''",
    'max_connections = 50',
    '',
  ].join('\n');
}

/** A SHA-512 digest in subresource-integrity form (`sha512-<base64>`), as npm gives it. */
export function integrityOf(digest: Buffer): string {
  return `sha512-${digest.toString('base64')}`;
}

// --- Running programs -------------------------------------------------------------------

interface Tool {
  code: number;
  output: string;
}

/**
 * Run a PostgreSQL program and wait for it to exit (not for its output to close: pg_ctl leaves
 * the database running with the same handles).
 */
function runTool(
  command: string,
  args: string[],
  options: { timeoutMs?: number; env?: NodeJS.ProcessEnv } = {},
): Promise<Tool> {
  return new Promise((resolve) => {
    let output = '';
    let child;
    try {
      child = spawn(command, args, {
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: options.env ?? process.env,
      });
    } catch (error) {
      resolve({ code: -1, output: String(error) });
      return;
    }
    const take = (chunk: Buffer) => {
      output = (output + chunk.toString()).slice(-20_000);
    };
    child.stdout.on('data', take);
    child.stderr.on('data', take);
    const timer = setTimeout(() => child.kill(), options.timeoutMs ?? 120_000);
    let done = false;
    const finish = (code: number) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      child.stdout.destroy();
      child.stderr.destroy();
      resolve({ code, output });
    };
    child.on('error', (error) => {
      output += error.message;
      finish(-1);
    });
    // Whatever output is left arrives just after the exit.
    child.on('exit', (code) => setTimeout(() => finish(code ?? -1), 200));
    child.on('close', (code) => finish(code ?? -1));
  });
}

/** The server program, running (an Electron utility process in the app, a child in tests). */
export interface ServerChild {
  /** Ask it to stop (it finishes what it's doing). */
  stop(): void;
  /** End it now. */
  kill(): void;
  onExit(listener: (code: number | null) => void): void;
  onOutput(listener: (text: string) => void): void;
}

export interface BuiltinServerDeps {
  /** Where everything goes (`<data dir>/server`). */
  dir: string;
  emit(progress: LocalServerProgress): void;
  /** The server program (main.js) and the web app it serves (null: none). */
  serverScript: string;
  webDir: string | null;
  /** Windows: the Visual C++ runtime PostgreSQL needs, put next to it (null: none). */
  runtimeDir?: string | null;
  spawnServer(script: string, env: Record<string, string>): ServerChild;
  fetch?: typeof fetch;
  platform?: NodeJS.Platform;
  arch?: string;
  /** "Start with the computer": open the app at login (it then starts the server). */
  openAtLogin?(on: boolean): void;
}

export class BuiltinServer {
  readonly engine = 'builtin' as const;
  private readonly platform: NodeJS.Platform;
  private readonly arch: string;
  private child: ServerChild | null = null;
  /** The server should be running (false: stopped by hand, or never started). */
  private wanted = false;
  private startedAt: number | null = null;
  private restarts: number[] = [];
  private log: string[] = [];
  private lastExit: string | null = null;
  private busy: Promise<Result<{ url: string }>> | null = null;
  private controlling: Promise<Result> | null = null;

  constructor(private readonly deps: BuiltinServerDeps) {
    this.platform = deps.platform ?? process.platform;
    this.arch = deps.arch ?? process.arch;
  }

  // --- Places and settings --------------------------------------------------------------

  private get envPath() {
    return join(this.deps.dir, '.env');
  }
  private get dataDir() {
    return join(this.deps.dir, 'database');
  }
  private get filesDir() {
    return join(this.deps.dir, 'files');
  }
  private get pgDir() {
    return join(this.deps.dir, 'pg', POSTGRES_VERSION);
  }
  private bin(name: string) {
    return join(this.pgDir, 'bin', this.platform === 'win32' ? `${name}.exe` : name);
  }

  private async readEnv(): Promise<Map<string, string>> {
    return parseEnv(await readFile(this.envPath, 'utf8').catch(() => ''));
  }

  private async writeEnv(env: Map<string, string>) {
    await mkdir(this.deps.dir, { recursive: true });
    const next = `${this.envPath}.new`;
    await writeFile(next, formatEnv(env), { mode: 0o600 });
    await rename(next, this.envPath);
  }

  private async setFlag(name: string, value: string | null) {
    const env = await this.readEnv();
    if (value === null) env.delete(name);
    else env.set(name, value);
    await this.writeEnv(env);
  }

  // --- Status ---------------------------------------------------------------------------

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

  /** Set up here before (its settings and database are there). */
  async isSetUp(): Promise<boolean> {
    const env = await this.readEnv();
    return Number(env.get('PORT')) > 0 && existsSync(join(this.dataDir, 'PG_VERSION'));
  }

  /** Whether it should start when the app opens: set up, with the computer, not stopped by hand. */
  async startsWithApp(): Promise<boolean> {
    const env = await this.readEnv();
    return (
      (await this.isSetUp()) && env.get('RESTART_POLICY') !== 'no' && env.get('STOPPED') !== 'true'
    );
  }

  /** Something is running that quitting should stop. */
  get running(): boolean {
    return this.child !== null || this.wanted;
  }

  async check(): Promise<LocalServerInfo> {
    const base = { docker: 'ready' as const, canInstall: false, engine: this.engine };
    if (!(await this.isSetUp())) {
      return { ...base, url: null, running: false, state: 'not-set-up', detail: null };
    }
    const port = Number((await this.readEnv()).get('PORT'));
    const url = `http://localhost:${port}`;
    const answers = await this.answers(port);
    if (answers) return { ...base, url, running: true, state: 'running', detail: null };
    if (this.child) {
      const state = serverState(false, 'running', this.startedAt, Date.now());
      return {
        ...base,
        url,
        running: false,
        state,
        detail: state === 'unhealthy' ? lastLines(this.log.join('\n'), 5) || null : null,
      };
    }
    return { ...base, url, running: false, state: 'stopped', detail: this.lastExit };
  }

  // --- The database ---------------------------------------------------------------------

  /** Download and unpack PostgreSQL unless it's here already. An error, or null. */
  private async ensurePostgres(): Promise<string | null> {
    if (existsSync(join(this.pgDir, '.complete'))) return null;
    const build = postgresBuild(this.platform, this.arch);
    if (!build) return 'The built-in server isn’t available for this computer.';
    const { emit } = this.deps;
    const parent = join(this.deps.dir, 'pg');
    await mkdir(parent, { recursive: true });
    const download = join(parent, `${POSTGRES_VERSION}.tgz`);
    const failed = await this.download(build, download);
    if (failed) return failed;
    emit({ step: 'download', detail: 'Unpacking the database…' });
    const unpacked = `${this.pgDir}.new`;
    try {
      await extractTgz(download, unpacked, 'package/native/');
      await hydrateLinks(unpacked);
    } catch (error) {
      await rm(unpacked, { recursive: true, force: true });
      return `Couldn’t unpack the database: ${(error as Error).message}`;
    }
    // Windows: the Visual C++ runtime PostgreSQL is built against, next to its programs.
    if (this.platform === 'win32' && this.deps.runtimeDir) {
      for (const name of ['vcruntime140.dll', 'msvcp140.dll', 'vcruntime140_1.dll']) {
        const from = join(this.deps.runtimeDir, name);
        if (existsSync(from)) await copyFile(from, join(unpacked, 'bin', name)).catch(() => {});
      }
    }
    await writeFile(join(unpacked, '.complete'), `${POSTGRES_VERSION}\n`);
    await rm(this.pgDir, { recursive: true, force: true });
    await rename(unpacked, this.pgDir);
    await rm(download, { force: true });
    // Builds of other versions aren't needed any more.
    for (const name of await readdir(parent)) {
      if (name !== POSTGRES_VERSION) await rm(join(parent, name), { recursive: true, force: true });
    }
    return null;
  }

  /** Download the build to `file`, checking its hash. An error, or null. */
  private async download(build: PostgresBuild, file: string): Promise<string | null> {
    const { emit } = this.deps;
    const doFetch = this.deps.fetch ?? fetch;
    const mb = (n: number) => Math.round(n / 1_000_000);
    emit({ step: 'download', detail: `Downloading the database (${mb(build.size)} MB)…` });
    // Given up when nothing arrives for a minute (no answer, or a download that stalls).
    const controller = new AbortController();
    let idle = setTimeout(() => controller.abort(), STALL_MS);
    const alive = () => {
      clearTimeout(idle);
      idle = setTimeout(() => controller.abort(), STALL_MS);
    };
    let response: Response;
    try {
      response = await doFetch(build.url, { signal: controller.signal });
    } catch {
      clearTimeout(idle);
      return 'Couldn’t download the database. Check the internet connection, then try again.';
    }
    if (!response.ok || !response.body) {
      clearTimeout(idle);
      return `Couldn’t download the database (HTTP ${response.status}). Try again later.`;
    }
    const total = Number(response.headers.get('content-length')) || build.size;
    const hash = createHash('sha512');
    const out = await open(file, 'w');
    let received = 0;
    let shown = 0;
    try {
      for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
        alive();
        hash.update(chunk);
        await out.write(chunk);
        received += chunk.length;
        if (received - shown >= 2_000_000) {
          shown = received;
          emit({
            step: 'download',
            detail: `Downloading the database: ${mb(received)} of ${mb(total)} MB`,
          });
        }
      }
    } catch {
      await out.close();
      await rm(file, { force: true });
      return 'The download stopped. Check the internet connection, then try again.';
    } finally {
      clearTimeout(idle);
    }
    await out.close();
    if (integrityOf(hash.digest()) !== build.integrity) {
      await rm(file, { force: true });
      return 'The downloaded database didn’t match what was expected, so it wasn’t used. Try again.';
    }
    return null;
  }

  /** Make the database (once). An error, or null. */
  private async initDatabase(env: Map<string, string>): Promise<string | null> {
    if (existsSync(join(this.dataDir, 'PG_VERSION'))) return null;
    const pwfile = join(this.deps.dir, '.pw');
    await writeFile(pwfile, `${env.get('POSTGRES_PASSWORD')}\n`, { mode: 0o600 });
    const common = [
      '-D',
      this.dataDir,
      '-U',
      DB_USER,
      `--pwfile=${pwfile}`,
      '-A',
      'scram-sha-256',
      '-E',
      'UTF8',
    ];
    try {
      // PostgreSQL's own Unicode locale: lower() and search fold case in every language, the
      // same on every computer. Plain C (ASCII case only) if that fails.
      let done = await runTool(this.bin('initdb'), [
        ...common,
        '--locale-provider=builtin',
        '--builtin-locale=C.UTF-8',
      ]);
      let locale = 'C.UTF-8';
      if (done.code !== 0) {
        await rm(this.dataDir, { recursive: true, force: true });
        done = await runTool(this.bin('initdb'), [...common, '--locale=C']);
        locale = 'C';
      }
      if (done.code !== 0) {
        await rm(this.dataDir, { recursive: true, force: true });
        return `Couldn’t make the database:\n${lastLines(done.output)}`;
      }
      // Which one it got (search folds case beyond ASCII only with C.UTF-8).
      await this.setFlag('DB_LOCALE', locale);
    } finally {
      await rm(pwfile, { force: true });
    }
    const conf = join(this.dataDir, 'postgresql.conf');
    await appendFile(conf, "\ninclude_if_exists = 'workspace.conf'\n");
    return null;
  }

  private async databaseUp(): Promise<boolean> {
    if (!existsSync(join(this.dataDir, 'PG_VERSION'))) return false;
    return (await runTool(this.bin('pg_ctl'), ['-D', this.dataDir, 'status'])).code === 0;
  }

  /** Start the database unless it's running. An error, or null. */
  private async startDatabase(): Promise<string | null> {
    if (await this.databaseUp()) return null;
    const env = await this.readEnv();
    let port = Number(env.get('DB_PORT')) || FIRST_DB_PORT;
    // Something else took its port while it was stopped: move to a free one.
    const free = await freePort(port);
    if (free !== port) {
      port = free;
      env.set('DB_PORT', String(port));
      await this.writeEnv(env);
    }
    await writeFile(join(this.dataDir, 'workspace.conf'), databaseConf(port));
    const logFile = join(this.deps.dir, 'database.log');
    await this.trimLog(logFile);
    const done = await runTool(
      this.bin('pg_ctl'),
      ['-D', this.dataDir, '-l', logFile, '-w', '-t', '90', 'start'],
      { timeoutMs: 120_000 },
    );
    if (done.code !== 0) {
      const log = await readFile(logFile, 'utf8').catch(() => '');
      return `The database didn’t start:\n${lastLines(log || done.output, 5)}`;
    }
    return null;
  }

  private async stopDatabase(): Promise<void> {
    if (!(await this.databaseUp())) return;
    await runTool(this.bin('pg_ctl'), ['-D', this.dataDir, '-m', 'fast', '-w', 'stop'], {
      timeoutMs: 60_000,
    });
  }

  private async trimLog(file: string) {
    const size = (await stat(file).catch(() => null))?.size ?? 0;
    if (size > LOG_LIMIT) await truncate(file, 0).catch(() => {});
  }

  // --- The server program ---------------------------------------------------------------

  private async startServer(): Promise<void> {
    if (this.child) return;
    const env = await this.readEnv();
    await mkdir(this.filesDir, { recursive: true });
    const logFile = join(this.deps.dir, 'server.log');
    await this.trimLog(logFile);
    const child = this.deps.spawnServer(
      this.deps.serverScript,
      serverEnvironment(env, { files: this.filesDir, web: this.deps.webDir }),
    );
    this.child = child;
    this.wanted = true;
    this.startedAt = Date.now();
    this.lastExit = null;
    let partial = '';
    child.onOutput((text) => {
      void appendFile(logFile, text).catch(() => {});
      const lines = (partial + text).split(/\r?\n/);
      partial = lines.pop() ?? '';
      this.log.push(...lines.filter((line) => line.trim()));
      if (this.log.length > 200) this.log.splice(0, this.log.length - 200);
    });
    child.onExit((code) => {
      if (this.child !== child) return;
      this.child = null;
      this.startedAt = null;
      if (!this.wanted) return;
      // It stopped by itself: start it again, unless it keeps doing so.
      this.lastExit = `The server stopped (code ${code ?? '?'}):\n${lastLines(this.log.join('\n'), 5)}`;
      const now = Date.now();
      this.restarts = this.restarts.filter((t) => now - t < 600_000);
      if (this.restarts.length >= RESTARTS) {
        this.wanted = false;
        return;
      }
      this.restarts.push(now);
      setTimeout(() => {
        if (this.wanted && !this.child) void this.startServer();
      }, 3000);
    });
  }

  /** Stop the server program (asked first, ended if it takes too long). */
  private async stopServer(): Promise<void> {
    this.wanted = false;
    const child = this.child;
    if (!child) return;
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        child.kill();
        resolve();
      }, STOP_TIMEOUT_MS);
      child.onExit(() => {
        clearTimeout(timer);
        resolve();
      });
      child.stop();
    });
    if (this.child === child) this.child = null;
    this.startedAt = null;
  }

  /** The database, then the server. An error, or null. */
  private async startAll(): Promise<string | null> {
    const failed = await this.startDatabase();
    if (failed) return failed;
    await this.startServer();
    return null;
  }

  // --- Setting up -----------------------------------------------------------------------

  /** Set the server up, or start it again (one at a time). */
  setup(): Promise<Result<{ url: string }>> {
    this.busy ??= this.runSetup().finally(() => {
      this.busy = null;
    });
    return this.busy;
  }

  private async runSetup(): Promise<Result<{ url: string }>> {
    const { emit } = this.deps;
    emit({ step: 'docker', detail: 'Getting the server’s folder ready…' });
    const existing = await this.readEnv();
    const env = builtinSettings(
      existing,
      existing.get('PORT') ? 0 : await freePort(FIRST_PORT),
      existing.get('DB_PORT') ? 0 : await freePort(FIRST_DB_PORT),
    );
    env.delete('STOPPED');
    await this.writeEnv(env);
    if (!existsSync(this.deps.serverScript)) {
      return { error: 'This copy of Workspace doesn’t include the server. Reinstall it.' };
    }

    emit({ step: 'download' });
    const missing = await this.ensurePostgres();
    if (missing) return { error: missing };

    emit({ step: 'start', detail: 'Starting the database…' });
    const init = await this.initDatabase(env);
    if (init) return { error: init };
    const db = await this.startDatabase();
    if (db) return { error: db };
    emit({ step: 'start', detail: 'Starting the server…' });
    this.restarts = [];
    await this.startServer();

    emit({ step: 'ready' });
    const port = Number(env.get('PORT'));
    const until = Date.now() + READY_TIMEOUT_MS;
    while (Date.now() < until) {
      if (await this.answers(port)) return { ok: { url: `http://localhost:${port}` } };
      if (!this.child && !this.wanted) break;
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
    return {
      error: `The server started but doesn’t answer at http://localhost:${port}:\n${lastLines(this.log.join('\n'), 5)}`,
    };
  }

  // --- Start, stop, restart -------------------------------------------------------------

  control(action: LocalServerAction): Promise<Result> {
    this.controlling ??= this.runControl(action).finally(() => {
      this.controlling = null;
    });
    return this.controlling;
  }

  private async runControl(action: LocalServerAction): Promise<Result> {
    if (this.busy) return { error: 'The server is being set up; try again in a moment.' };
    if (!(await this.isSetUp())) return { error: 'No server is set up on this computer.' };
    if (action === 'stop') {
      await this.setFlag('STOPPED', 'true');
      await this.stopServer();
      await this.stopDatabase();
      return { ok: true };
    }
    await this.setFlag('STOPPED', null);
    if (action === 'restart') await this.stopServer();
    this.restarts = [];
    const failed = await this.startAll();
    return failed ? { error: failed } : { ok: true };
  }

  /** Quitting: stop the server and its database (they run only with the app). */
  async shutdown(): Promise<void> {
    await this.stopServer();
    await this.stopDatabase();
  }

  /** "Start with the computer": remembered, and the app opens at login to start it. */
  async setRestartPolicy(withComputer: boolean): Promise<Result<{ applied: boolean }>> {
    if (!(await this.isSetUp())) return { ok: { applied: false } };
    await this.setFlag('RESTART_POLICY', restartPolicy(withComputer));
    if (withComputer) this.deps.openAtLogin?.(true);
    return { ok: { applied: true } };
  }

  // --- Teammates over SSH ---------------------------------------------------------------

  async ssh(): Promise<LocalServerSsh> {
    const env = await this.readEnv();
    const listenPort = Number(env.get('SSH_LISTEN_PORT')) || DEFAULT_SSH_PORT;
    return {
      enabled: env.get('SSH_ON') === 'true' && env.get('SSH_BIND') !== '127.0.0.1',
      listenPort,
      publicHost: env.get('SSH_PUBLIC_HOST') ?? '',
      publicPort: Number(env.get('SSH_PUBLIC_PORT')) || listenPort,
    };
  }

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

  /** Save the gateway's settings; a running server restarts with them. */
  private async applySsh(
    env: Map<string, string>,
    direct: boolean,
  ): Promise<Result<{ applied: boolean }>> {
    const relay = !!env.get('SSH_RELAY_HOST');
    if (direct || !relay) env.delete('SSH_BIND');
    else env.set('SSH_BIND', '127.0.0.1');
    if (direct || relay) env.set('SSH_ON', 'true');
    else env.delete('SSH_ON');
    await this.writeEnv(env);
    if (!this.child) return { ok: { applied: false } };
    await this.stopServer();
    await this.startServer();
    return { ok: { applied: true } };
  }
}
