/**
 * The built-in server for real: PostgreSQL downloaded and checked, its database made, the server
 * program (apps/server's build) run against it, stopped, started and restarted, the data kept.
 * Slow and needs the internet, so it runs only with BUILTIN_SERVER_IT=1 (CI runs it on Windows,
 * macOS and Linux). PostgreSQL won't run as root: run it as an ordinary user.
 */
import { fork } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { BuiltinServer, type ServerChild } from './builtin-server';
import type { LocalServerProgress } from '../shared/ipc';

const script = resolve(
  process.env.BUILTIN_SERVER_SCRIPT ?? join(__dirname, '../../../server/dist/main.js'),
);

/** The server program as a child process (the app runs it as an Electron utility process). */
function spawnServer(path: string, env: Record<string, string>): ServerChild {
  const child = fork(path, [], {
    env: { ...process.env, ...env },
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  });
  const exits = new EventEmitter();
  child.on('exit', (code) => exits.emit('exit', code));
  return {
    stop: () => child.connected && child.send('shutdown'),
    kill: () => child.kill('SIGKILL'),
    onExit: (listener) => exits.on('exit', listener),
    onOutput: (listener) => {
      child.stdout?.on('data', (chunk: Buffer) => listener(chunk.toString()));
      child.stderr?.on('data', (chunk: Buffer) => listener(chunk.toString()));
    },
  };
}

describe.skipIf(!process.env.BUILTIN_SERVER_IT)('the built-in server, for real', () => {
  let dir = '';
  let server: BuiltinServer;
  const steps: LocalServerProgress[] = [];

  afterAll(async () => {
    await server?.shutdown();
    if (dir) await rm(dir, { recursive: true, force: true }).catch(() => {});
  });

  it('sets up: downloads PostgreSQL, makes the database, starts the server', async () => {
    expect(existsSync(script), `the server's build at ${script}`).toBe(true);
    dir = await mkdtemp(join(tmpdir(), 'workspace-builtin-'));
    server = new BuiltinServer({
      dir,
      emit: (progress) => steps.push(progress),
      serverScript: script,
      webDir: null,
      spawnServer,
      runtimeDir: process.env.BUILTIN_SERVER_RUNTIME ?? null,
    });
    expect((await server.check()).state).toBe('not-set-up');
    const result = await server.setup();
    expect(result, JSON.stringify(result)).toHaveProperty('ok');
    if (!('ok' in result)) return;
    expect(result.ok.url).toMatch(/^http:\/\/localhost:\d+$/);
    expect(new Set(steps.map((s) => s.step))).toEqual(
      new Set(['docker', 'download', 'start', 'ready']),
    );
    const info = await server.check();
    expect(info).toMatchObject({ state: 'running', running: true, engine: 'builtin' });
    expect(await server.isSetUp()).toBe(true);
    expect(await server.startsWithApp()).toBe(true);
  }, 600_000);

  it('keeps an account across stop, start and restart', async () => {
    const url = (await server.check()).url!.replace('localhost', '127.0.0.1');
    const json = { 'content-type': 'application/json', 'x-workspace-client': 'test' };
    // The first account (later ones need an invite).
    const signup = await fetch(`${url}/api/auth/signup`, {
      method: 'POST',
      headers: json,
      body: JSON.stringify({
        name: 'Ada',
        email: 'ada@example.com',
        password: 'a long password 1',
        client: 'desktop',
      }),
    });
    expect(signup.status, await signup.clone().text()).toBe(201);

    expect(await server.control('stop')).toEqual({ ok: true });
    expect((await server.check()).state).toBe('stopped');
    expect(await server.startsWithApp()).toBe(false);

    expect(await server.control('start')).toEqual({ ok: true });
    const answered = async () => {
      for (let i = 0; i < 120; i++) {
        if ((await server.check()).state === 'running') return true;
        await new Promise((r) => setTimeout(r, 1000));
      }
      return false;
    };
    expect(await answered()).toBe(true);
    expect(await server.control('restart')).toEqual({ ok: true });
    expect(await answered()).toBe(true);

    const login = await fetch(`${url}/api/auth/login`, {
      method: 'POST',
      headers: json,
      body: JSON.stringify({
        email: 'ada@example.com',
        password: 'a long password 1',
        client: 'desktop',
      }),
    });
    expect(login.status, await login.clone().text()).toBe(200);
    const env = await readFile(join(dir, '.env'), 'utf8');
    expect(env).toContain('ENGINE=builtin');
    // PostgreSQL's Unicode locale (not the ASCII-only fallback).
    expect(env).toContain('DB_LOCALE=C.UTF-8');
    expect(env).not.toContain('STOPPED=');
  }, 600_000);

  it('stops everything when the app quits', async () => {
    await server.shutdown();
    expect((await server.check()).state).toBe('stopped');
    expect(server.running).toBe(false);
  }, 120_000);
});
