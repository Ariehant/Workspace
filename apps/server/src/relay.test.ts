/**
 * The VPS relay against a real OpenSSH sshd (skipped where sshd isn't installed): the gateway's
 * reverse forward, a teammate going through the VPS with the join key, and the restrictions on
 * the two keys in `authorized_keys`.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Duplex } from 'node:stream';
import { decodeInviteCode, keyBody, relayAuthorizedKeys } from '@workspace/core';
import { PgStore } from '@workspace/storage-remote';
import { createTestDatabase } from '@workspace/storage-remote/testing';
import ssh2, { type ClientChannel, type ConnectConfig } from 'ssh2';
import { afterAll, afterEach, beforeAll, describe, expect, inject, it, vi } from 'vitest';
import { buildServer } from './app';
import { loadConfig } from './config';
import { FsStorage } from './files';
import { sshFingerprint } from './ssh/gateway';
import { SshRelay } from './ssh/relay';
import { SSHD, startSshd, type TestSshd } from './ssh/test-sshd';
import { newSshKeyPair } from './ssh/keys';
import { testGateways } from './ssh/test-sshgate';

const { Client } = ssh2;
type SshClient = InstanceType<typeof Client>;

let dir: string;
let sshd: TestSshd | null = null;
const cleanups: (() => Promise<unknown> | void)[] = [];
const relayPair = newSshKeyPair();
const joinPair = newSshKeyPair();
let remotePort = 0;

const freePort = () =>
  new Promise<number>((resolve) => {
    const probe = createServer().listen(0, '127.0.0.1', () => {
      const { port } = probe.address() as { port: number };
      probe.close(() => resolve(port));
    });
  });

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'workspace-relay-'));
  sshd = await startSshd();
  remotePort = await freePort();
  sshd?.authorize(
    relayAuthorizedKeys({
      relayKey: relayPair.public,
      joinKey: joinPair.public,
      remotePort,
      id: 'test',
    }),
  );
});
// After each test: only one gateway at a time may hold the VPS's relay port.
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});
afterAll(async () => {
  // SSHD_LOG=<file> keeps what sshd said (to see why it refused a key).
  if (process.env.SSHD_LOG) writeFileSync(process.env.SSHD_LOG, sshd?.log() ?? '');
  await sshd?.stop();
  rmSync(dir, { recursive: true, force: true });
});

async function setup(kind: ReturnType<typeof testGateways>[number]) {
  const store = new PgStore(await createTestDatabase(inject('pgUrl')), { max: 6 });
  await store.migrate();
  const files = mkdtempSync(join(dir, 'files-'));
  const config = loadConfig({
    DATABASE_URL: 'postgres://unused',
    LOG_LEVEL: 'silent',
    FILES_DIR: files,
    SIGNUP: 'invite',
    PUBLIC_URL: 'http://app.test',
    SSH_PORT: '2222',
    SSH_RELAY_HOST: sshd!.host,
    SSH_RELAY_PORT: String(sshd!.port),
    SSH_RELAY_USER: sshd!.user,
    SSH_RELAY_FINGERPRINT: sshd!.fingerprint,
    SSH_RELAY_REMOTE_PORT: String(remotePort),
    SSH_RELAY_KEY: keyBody(relayPair.private),
    SSH_RELAY_JOIN_KEY: keyBody(joinPair.private),
    SSH_GATEWAY: kind.name,
    ...(kind.bin ? { SSHGATE_BIN: kind.bin } : {}),
  });
  // The gateway listens only on loopback here: teammates come through the VPS.
  config.ssh = { ...config.ssh!, port: 0 };
  const app = buildServer({ config, store, files: new FsStorage(files), mailer: null });
  await app.listen({ host: '127.0.0.1', port: 0 });
  await app.ssh!.start();
  cleanups.push(
    () => app.close(),
    () => store.close(),
  );
  const call = async (method: string, url: string, token?: string, payload?: object) => {
    const res = await app.inject({
      method: method as 'GET',
      url,
      payload,
      headers: token ? { authorization: `Bearer ${token}` } : { 'x-workspace-client': 'test' },
    });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    return { status: res.statusCode, body: res.json() as Record<string, any> };
  };
  const signup = await call('POST', '/api/auth/signup', undefined, {
    email: 'ada@lab.io',
    name: 'Ada',
    password: 'long password',
    client: 'desktop',
  });
  const token = signup.body.token as string;
  const ws = (await call('POST', '/api/workspaces', token, { name: 'Lab' })).body.workspace
    .id as string;
  return { app, call, token, ws };
}

/** Connect (host key checked); resolves once signed in. */
function connect(config: ConnectConfig & { fingerprint: string }) {
  return new Promise<SshClient>((resolve, reject) => {
    const client = new Client();
    client
      .on('ready', () => resolve(client))
      .on('error', reject)
      .connect({
        ...config,
        readyTimeout: 10_000,
        hostVerifier: (key: Buffer) => sshFingerprint(key) === config.fingerprint,
      });
    cleanups.push(() => void client.end());
  });
}

const vps = (privateKey: string) =>
  connect({
    host: sshd!.host,
    port: sshd!.port,
    username: sshd!.user,
    privateKey,
    fingerprint: sshd!.fingerprint,
  });

function forward(client: SshClient, host: string, port: number) {
  return new Promise<ClientChannel>((resolve, reject) =>
    client.forwardOut('127.0.0.1', 0, host, port, (error, stream) =>
      error ? reject(error) : resolve(stream),
    ),
  );
}

/** An HTTP GET through a forward: the status. */
async function get(client: SshClient, path: string) {
  const stream = await forward(client, 'workspace', 80);
  return new Promise<number>((resolve) => {
    let data = '';
    stream.on('data', (chunk: Buffer) => (data += chunk.toString()));
    // The response ends with an EOF (sshgate half-closes, as OpenSSH does); then end ours.
    stream.on('end', () => {
      stream.end();
      resolve(Number(/^HTTP\/1\.1 (\d+)/.exec(data)?.[1] ?? 0));
    });
    stream.write(`GET ${path} HTTP/1.1\r\nHost: workspace\r\nConnection: close\r\n\r\n`);
  });
}

/** Run a command: its output and exit code (null: refused). */
function exec(client: SshClient, command: string) {
  return new Promise<{ out: string; code: number | null }>((resolve) => {
    client.exec(command, (error, stream) => {
      if (error) return resolve({ out: '', code: null });
      let out = '';
      stream.on('data', (chunk: Buffer) => (out += chunk.toString()));
      stream.stderr.on('data', (chunk: Buffer) => (out += chunk.toString()));
      stream.on('close', (code: number | null) => resolve({ out, code }));
    });
  });
}

const refused = (promise: Promise<unknown>) => expect(promise).rejects.toThrow();

describe.skipIf(!SSHD)('the VPS relay (real sshd)', () => {
  it.each(testGateways())(
    'keeps a reverse forward on the VPS; teammates reach the gateway through it ($name)',
    async (kind) => {
      const s = await setup(kind);
      await vi.waitFor(
        async () => {
          const info = await s.call('GET', '/api/ssh/info', s.token);
          expect(info.body.relay).toMatchObject({
            host: sshd!.host,
            port: sshd!.port,
            fingerprint: sshd!.fingerprint,
            state: 'connected',
          });
        },
        { timeout: 15_000 },
      );

      // The invite code carries the relay and the join key; there's no direct address.
      const res = await s.call('POST', `/api/workspaces/${s.ws}/invites`, s.token, {
        emails: ['bob@lab.io'],
        role: 'member',
      });
      const code = decodeInviteCode(res.body.invites[0].code)!;
      expect(code.host).toBe('');
      expect(code.relay).toMatchObject({
        host: sshd!.host,
        port: sshd!.port,
        user: sshd!.user,
        fingerprint: sshd!.fingerprint,
        remotePort,
      });

      // Bob: the VPS with the join key, its loopback port, then the gateway through that.
      const hop = await vps(code.relay!.key);
      const road: Duplex = await forward(hop, '127.0.0.1', code.relay!.remotePort);
      const gateway = await connect({
        sock: road,
        username: 'invite',
        password: code.token,
        fingerprint: code.fingerprint,
      });
      expect(await get(gateway, '/api/health')).toBe(200);
      // The gateway's own sign-in still decides: a wrong password through the relay is refused.
      const hop2 = await vps(code.relay!.key);
      const road2 = await forward(hop2, '127.0.0.1', code.relay!.remotePort);
      await refused(
        connect({
          sock: road2,
          username: 'invite',
          password: 'not-a-real-invite-token',
          fingerprint: code.fingerprint,
        }),
      );
    },
  );

  it('the join key may only open the relay port, and runs nothing', async () => {
    const join = await vps(joinPair.private);
    await refused(forward(join, '127.0.0.1', sshd!.port));
    await refused(forward(join, 'example.com', 80));
    // It can't listen anywhere useful: not on another port, nor on the relay's own.
    for (const port of [remotePort + 1, remotePort]) {
      await refused(
        new Promise<void>((resolve, reject) =>
          join.forwardIn('127.0.0.1', port, (error) => (error ? reject(error) : resolve())),
        ),
      );
    }
    const ran = await exec(join, 'id');
    expect(ran.out).not.toMatch(/uid=/);
    expect(ran.code).not.toBe(0);
  });

  it('the gateway’s key may only listen on the relay port, and opens nothing else', async () => {
    const relay = await vps(relayPair.private);
    await refused(forward(relay, '127.0.0.1', sshd!.port));
    await refused(forward(relay, 'example.com', 80));
    await refused(
      new Promise<void>((resolve, reject) =>
        relay.forwardIn('127.0.0.1', remotePort + 1, (error) =>
          error ? reject(error) : resolve(),
        ),
      ),
    );
    const ran = await exec(relay, 'id');
    expect(ran.out).not.toMatch(/uid=/);
  });

  it('won’t use a VPS whose host key isn’t the one set up', async () => {
    const relay = new SshRelay({
      relay: {
        host: sshd!.host,
        port: sshd!.port,
        user: sshd!.user,
        fingerprint: `SHA256:${'A'.repeat(42)}Q`,
        remotePort,
        key: relayPair.private,
        joinKey: joinPair.private,
      },
      onConnection: () => {},
    });
    cleanups.push(() => relay.close());
    relay.start();
    await vi.waitFor(() => expect(relay.current.state).toBe('offline'), { timeout: 10_000 });
    expect(relay.current).toMatchObject({ error: /isn’t the one set up/ });
  });
});
