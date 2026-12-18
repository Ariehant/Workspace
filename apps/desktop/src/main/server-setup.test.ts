import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { keyBody, keyFromBody } from '@workspace/core';
import { utils } from 'ssh2';
import { describe, expect, it } from 'vitest';
import {
  IMAGE_REPO,
  LocalServer,
  dockerState,
  formatEnv,
  UNHEALTHY_AFTER_MS,
  imageCandidates,
  parseEnv,
  parsePs,
  restartPolicy,
  secret,
  serverState,
  settingsFor,
  stepOf,
} from './server-setup';

describe('the server on this computer', () => {
  it('reads and writes .env, the last value winning', () => {
    const env = parseEnv('# a comment\nA=1\n\nB=two words\nA=3\r\nnot a line\n');
    expect([...env]).toEqual([
      ['A', '3'],
      ['B', 'two words'],
    ]);
    expect(formatEnv(env)).toBe('A=3\nB=two words\n');
  });

  it('makes the secrets once and keeps what is there', () => {
    let n = 0;
    const made = settingsFor(new Map(), 3001, `${IMAGE_REPO}:main`, () => `secret-${++n}`);
    expect(Object.fromEntries(made)).toEqual({
      POSTGRES_PASSWORD: 'secret-1',
      SECRETS_KEY: 'secret-2',
      SIGNUP: 'invite',
      PORT: '3001',
      SERVER_IMAGE: `${IMAGE_REPO}:main`,
    });
    const again = settingsFor(made, 3005, `${IMAGE_REPO}:latest`, () => 'other');
    expect(again).toEqual(made);
    // A setting the person added stays.
    expect(settingsFor(new Map([['SMTP_URL', 'smtp://x']]), 3000, 'i').get('SMTP_URL')).toBe(
      'smtp://x',
    );
  });

  it('makes long random secrets', () => {
    const a = secret();
    expect(a).toMatch(/^[A-Za-z0-9]{40}$/);
    expect(secret()).not.toBe(a);
  });

  it('tries the image used before, this version, the newest release, then main', () => {
    expect(imageCandidates('1.2.0')).toEqual([
      `${IMAGE_REPO}:1.2.0`,
      `${IMAGE_REPO}:latest`,
      `${IMAGE_REPO}:main`,
    ]);
    expect(imageCandidates('1.0.0-rc.1', `${IMAGE_REPO}:main`)).toEqual([
      `${IMAGE_REPO}:main`,
      `${IMAGE_REPO}:1.0.0-rc.1`,
      `${IMAGE_REPO}:latest`,
    ]);
    expect(imageCandidates('dev')).toEqual([`${IMAGE_REPO}:latest`, `${IMAGE_REPO}:main`]);
  });

  it('tells why Docker can’t be used', () => {
    expect(dockerState('', true)).toBe('missing');
    expect(
      dockerState(
        'permission denied while trying to connect to the Docker daemon socket at unix:///var/run/docker.sock',
        false,
      ),
    ).toBe('no-access');
    expect(
      dockerState('Cannot connect to the Docker daemon at unix:///var/run/docker.sock.', false),
    ).toBe('not-running');
    expect(dockerState('error during connect: open //./pipe/dockerDesktopLinuxEngine', false)).toBe(
      'not-running',
    );
  });

  it('follows install.sh’s steps', () => {
    expect(stepOf('==> Installing Docker')).toBe('docker');
    expect(stepOf('==> Starting Docker')).toBe('docker');
    expect(stepOf('==> Downloading the server')).toBe('download');
    expect(stepOf('==> Starting the server')).toBe('start');
    expect(stepOf('==> Waiting for the server')).toBe('ready');
    expect(stepOf('Pulling fs layer')).toBeNull();
  });

  it('reads `docker compose ps` in both of its JSON shapes', () => {
    const lines =
      '{"Service":"postgres","State":"running","Name":"workspace-local-postgres-1"}\n' +
      '{"Service":"server","State":"exited","Name":"workspace-local-server-1"}\n';
    expect(Object.fromEntries(parsePs(lines))).toEqual({ postgres: 'running', server: 'exited' });
    const array = '[{"Service":"server","State":"running"},{"Service":7}]';
    expect(Object.fromEntries(parsePs(array))).toEqual({ server: 'running' });
    expect(parsePs('').size).toBe(0);
    expect(parsePs('no such project').size).toBe(0);
  });

  it('tells running, starting, unhealthy and stopped apart', () => {
    const now = 1_000_000_000;
    expect(serverState(true, undefined, null, now)).toBe('running');
    expect(serverState(false, 'running', now - 10_000, now)).toBe('starting');
    expect(serverState(false, 'restarting', now - UNHEALTHY_AFTER_MS, now)).toBe('unhealthy');
    expect(serverState(false, 'exited', now - UNHEALTHY_AFTER_MS, now)).toBe('stopped');
    expect(serverState(false, undefined, null, now)).toBe('stopped');
  });

  it('starts with the computer unless asked not to', () => {
    expect(restartPolicy(true)).toBe('unless-stopped');
    expect(restartPolicy(false)).toBe('no');
  });
});

describe('teammates over SSH on the server here', () => {
  /** A server set up in a folder, with no Docker (so nothing runs: `applied` is false). */
  function server() {
    const dir = mkdtempSync(join(tmpdir(), 'local-server-'));
    writeFileSync(join(dir, '.env'), 'PORT=8080\n');
    const local = new LocalServer({
      dir,
      version: '0.0.0',
      emit: () => {},
      docker: join(dir, 'no-docker'),
      platform: 'darwin',
    });
    const env = () => parseEnv(readFileSync(join(dir, '.env'), 'utf8'));
    const composeFile = () => existsSync(join(dir, 'docker-compose.ssh.yml'));
    return { dir, local, env, composeFile };
  }
  const relay = {
    id: 'abc123',
    host: 'vps.example.com',
    port: 2200,
    user: 'relay',
    fingerprint: 'SHA256:abc',
    remotePort: 41000,
    // As the server reads them back (the same keys, wrapped at 70).
    key: keyFromBody(keyBody(utils.generateKeyPairSync('ed25519').private)),
    joinKey: keyFromBody(keyBody(utils.generateKeyPairSync('ed25519').private)),
  };

  it('keeps the gateway’s port off the network when teammates come only through the relay', async () => {
    const { dir, local, env, composeFile } = server();
    try {
      expect(await local.relay()).toBeNull();
      expect(await local.setRelay(relay)).toEqual({ ok: { applied: false } });
      expect(await local.relay()).toEqual(relay);
      expect(env().get('SSH_BIND')).toBe('127.0.0.1');
      expect(env().get('SSH_RELAY_KEY')).not.toContain('BEGIN');
      expect(composeFile()).toBe(true);
      expect((await local.ssh()).enabled).toBe(false);
      // Straight to this computer too: the port is published.
      await local.setSsh({
        enabled: true,
        listenPort: 2222,
        publicHost: 'home.example.com',
        publicPort: 2222,
      });
      expect(env().has('SSH_BIND')).toBe(false);
      expect((await local.ssh()).enabled).toBe(true);
      expect(await local.relay()).toEqual(relay);
      // The relay goes; direct stays.
      await local.setRelay(null);
      expect(await local.relay()).toBeNull();
      expect([...env().keys()].filter((name) => name.startsWith('SSH_RELAY'))).toEqual([]);
      expect((await local.ssh()).enabled).toBe(true);
      expect(composeFile()).toBe(true);
      // Neither: the gateway goes.
      await local.setSsh({ enabled: false, listenPort: 2222, publicHost: '', publicPort: 2222 });
      expect(composeFile()).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('needs the server set up first', async () => {
    const { dir, local } = server();
    writeFileSync(join(dir, '.env'), '');
    try {
      expect(await local.setRelay(relay)).toEqual({
        error: 'Set up the server on this computer first.',
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
