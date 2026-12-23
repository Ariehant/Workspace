/**
 * The SSH gateway against real clients (ssh2) and a real database: invites as a one-time
 * password, registered keys, forwards only to this server, and access ending.
 */
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PgStore } from '@workspace/storage-remote';
import { createTestDatabase } from '@workspace/storage-remote/testing';
import { decodeInviteCode } from '@workspace/core';
import ssh2, { type ClientChannel } from 'ssh2';
import { afterAll, afterEach, beforeAll, describe, expect, inject, it, vi } from 'vitest';
import { buildServer } from './app';
import { loadConfig } from './config';
import { FsStorage } from './files';
import { hostKey, readPublicKey, sshFingerprint } from './ssh/gateway';
import { newSshKeyPair } from './ssh/keys';
import { testGateways } from './ssh/test-sshgate';

const { Client } = ssh2;

let dir: string;
const cleanups: (() => Promise<unknown> | void)[] = [];
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'workspace-ssh-'));
});
// After each test, so the database connections of one setup are closed before the next
// (the suite runs once per gateway).
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});
afterAll(async () => {
  rmSync(dir, { recursive: true, force: true });
});

type Kind = ReturnType<typeof testGateways>[number];

async function setup(kind: Kind) {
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
    SSH_PUBLIC_HOST: 'lab.example.net',
    SSH_PUBLIC_PORT: '2200',
    SSH_GATEWAY: kind.name,
    ...(kind.bin ? { SSHGATE_BIN: kind.bin } : {}),
  });
  config.ssh = { ...config.ssh!, port: 0 };
  const app = buildServer({ config, store, files: new FsStorage(files), mailer: null });
  await app.listen({ host: '127.0.0.1', port: 0 });
  const sshPort = await app.ssh!.start();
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
  const signup = async (email: string, invite?: string) => {
    const res = await call('POST', '/api/auth/signup', undefined, {
      email,
      name: email.split('@')[0],
      password: 'long password',
      client: 'desktop',
      ...(invite ? { invite } : {}),
    });
    return { token: res.body.token as string, id: res.body.user?.id as string };
  };
  const ada = await signup('ada@lab.io');
  const ws = (await call('POST', '/api/workspaces', ada.token, { name: 'Lab' })).body.workspace
    .id as string;
  const invite = async (email: string) => {
    const res = await call('POST', `/api/workspaces/${ws}/invites`, ada.token, {
      emails: [email],
      role: 'member',
    });
    return (res.body.invites[0].link as string).split('/invite/')[1]!;
  };
  return { app, config, store, sshPort, call, signup, ada, ws, invite, gateway: app.ssh! };
}

type Auth = { password: string } | { privateKey: string };

/** Connect, checking the host key; resolves with the client once signed in. */
function connect(port: number, fingerprint: string, auth: Auth, username = 'invite') {
  return new Promise<InstanceType<typeof Client>>((resolve, reject) => {
    const client = new Client();
    client
      .on('ready', () => resolve(client))
      .on('error', reject)
      .connect({
        host: '127.0.0.1',
        port,
        username,
        ...auth,
        hostVerifier: (key: Buffer) =>
          `SHA256:${createHash('sha256').update(key).digest('base64').replace(/=+$/, '')}` ===
          fingerprint,
        readyTimeout: 5_000,
      });
    cleanups.push(() => void client.end());
  });
}

function forward(client: InstanceType<typeof Client>, host = 'workspace', port = 80) {
  return new Promise<ClientChannel>((resolve, reject) =>
    client.forwardOut('127.0.0.1', 0, host, port, (error, stream) =>
      error ? reject(error) : resolve(stream),
    ),
  );
}

/** An HTTP GET through a forward: the status. */
async function get(client: InstanceType<typeof Client>, path: string, token?: string) {
  const stream = await forward(client);
  return new Promise<number>((resolve) => {
    let data = '';
    stream.on('data', (chunk: Buffer) => (data += chunk.toString()));
    // The response ends with an EOF (sshgate half-closes, as OpenSSH does); then end ours.
    stream.on('end', () => {
      stream.end();
      resolve(Number(/^HTTP\/1\.1 (\d+)/.exec(data)?.[1] ?? 0));
    });
    stream.write(
      `GET ${path} HTTP/1.1\r\nHost: workspace\r\nConnection: close\r\n` +
        (token ? `Authorization: Bearer ${token}\r\n` : '') +
        '\r\n',
    );
  });
}

const closed = (client: InstanceType<typeof Client>) =>
  new Promise<void>((resolve) => client.once('close', () => resolve()));

describe.each(testGateways())('the SSH gateway ($name)', (kind) => {
  it('tells signed-in people how to reach it', async () => {
    const s = await setup(kind);
    const info = await s.call('GET', '/api/ssh/info', s.ada.token);
    expect(info.body).toEqual({
      enabled: true,
      host: 'lab.example.net',
      port: 2200,
      fingerprint: s.gateway.fingerprint,
      relay: null,
    });
    expect(s.gateway.fingerprint).toMatch(/^SHA256:[\w+/]{43}$/);
    expect((await s.call('GET', '/api/ssh/info')).status).toBe(401);
  });

  it('gives each new invite a code for the desktop app, with the gateway and its key', async () => {
    const s = await setup(kind);
    const res = await s.call('POST', `/api/workspaces/${s.ws}/invites`, s.ada.token, {
      emails: ['cy@lab.io'],
      role: 'member',
      access: 'view',
    });
    const invite = res.body.invites[0];
    expect(decodeInviteCode(invite.code)).toEqual({
      host: 'lab.example.net',
      port: 2200,
      fingerprint: s.gateway.fingerprint,
      token: (invite.link as string).split('/invite/')[1],
      email: 'cy@lab.io',
      workspace: 'Lab',
      // Whose workspace it is: the joining app shows it.
      owner: 'ada',
      role: 'viewer',
    });
  });

  it('an invite works as the password until it is used; the tunnel still needs a sign-in', async () => {
    const s = await setup(kind);
    const token = await s.invite('bob@lab.io');
    const client = await connect(s.sshPort, s.gateway.fingerprint, { password: token });
    expect(await get(client, '/api/health')).toBe(200);
    expect(await get(client, '/api/auth/me')).toBe(401);
    const bob = await s.signup('bob@lab.io', token);
    expect(await get(client, '/api/auth/me', bob.token)).toBe(200);
    // Used: it doesn't open the gateway again.
    await expect(connect(s.sshPort, s.gateway.fingerprint, { password: token })).rejects.toThrow(
      /authentication/i,
    );
    await expect(
      connect(s.sshPort, s.gateway.fingerprint, { password: 'not-an-invite' }),
    ).rejects.toThrow(/authentication/i);
  });

  it('a registered key connects; removing it, or the person, closes the connection', async () => {
    const s = await setup(kind);
    const bob = await s.signup('bob@lab.io', await s.invite('bob@lab.io'));
    const pair = newSshKeyPair();
    const added = await s.call('POST', '/api/ssh/keys', bob.token, {
      publicKey: pair.public,
      label: 'Laptop',
    });
    expect(added.status).toBe(201);
    expect(added.body.key.fingerprint).toBe(readPublicKey(pair.public)!.fingerprint);
    // Someone else can't add it too.
    expect(
      (await s.call('POST', '/api/ssh/keys', s.ada.token, { publicKey: pair.public })).status,
    ).toBe(409);
    expect(
      (await s.call('POST', '/api/ssh/keys', bob.token, { publicKey: 'nonsense' })).status,
    ).toBe(400);

    let client = await connect(
      s.sshPort,
      s.gateway.fingerprint,
      { privateKey: pair.private },
      'bob',
    );
    expect(await get(client, '/api/auth/me', bob.token)).toBe(200);
    // Its last use is noted (without holding up the sign-in).
    await vi.waitFor(async () => {
      const list = await s.call('GET', '/api/ssh/keys', bob.token);
      expect(list.body.keys).toHaveLength(1);
      expect(list.body.keys[0].lastUsedAt).not.toBeNull();
    });

    // Removed from the workspace (his only one): closed, and not let in again.
    let ended = closed(client);
    expect(
      (await s.call('DELETE', `/api/workspaces/${s.ws}/members/${bob.id}`, s.ada.token)).status,
    ).toBe(200);
    await ended;
    await expect(
      connect(s.sshPort, s.gateway.fingerprint, { privateKey: pair.private }, 'bob'),
    ).rejects.toThrow(/authentication/i);

    // Back in; then the key is deleted.
    const again = await s.call('POST', '/api/auth/login', undefined, {
      email: 'bob@lab.io',
      password: 'long password',
      client: 'desktop',
    });
    const bobToken = again.body.token as string;
    const rejoin = await s.invite('bob@lab.io');
    expect((await s.call('POST', `/api/invites/${rejoin}/accept`, bobToken)).status).toBe(200);
    client = await connect(s.sshPort, s.gateway.fingerprint, { privateKey: pair.private }, 'bob');
    ended = closed(client);
    expect((await s.call('DELETE', `/api/ssh/keys/${added.body.key.id}`, bobToken)).status).toBe(
      200,
    );
    await ended;
  });

  it('only forwards to this server: no shell, exec or other destinations', async () => {
    const s = await setup(kind);
    const client = await connect(s.sshPort, s.gateway.fingerprint, {
      password: await s.invite('bob@lab.io'),
    });
    await expect(forward(client, '127.0.0.1', 22)).rejects.toThrow();
    await expect(forward(client, 'example.com', 80)).rejects.toThrow();
    await expect(
      new Promise((resolve, reject) =>
        client.exec('id', (error, stream) => (error ? reject(error) : resolve(stream))),
      ),
    ).rejects.toThrow();
    await expect(
      new Promise((resolve, reject) =>
        client.shell((error, stream) => (error ? reject(error) : resolve(stream))),
      ),
    ).rejects.toThrow();
    await expect(
      new Promise((resolve, reject) =>
        client.forwardIn('127.0.0.1', 0, (error) => (error ? reject(error) : resolve(null))),
      ),
    ).rejects.toThrow();
    // The connection is still fine for what it's for.
    expect(await get(client, '/api/health')).toBe(200);
  });

  it('a client expecting another host key refuses to connect', async () => {
    const s = await setup(kind);
    await expect(
      connect(s.sshPort, 'SHA256:wrong', { password: await s.invite('bob@lab.io') }),
    ).rejects.toThrow();
  });

  it('keeps its host key; many wrong passwords make an address wait', async () => {
    const s = await setup(kind);
    // The key file either gateway makes and reads, so invite codes survive a switch.
    const file = s.config.ssh!.hostKeyFile;
    expect(file).toContain('.ssh-host-key');
    expect(sshFingerprint(hostKey(file).key.getPublicSSH())).toBe(s.gateway.fingerprint);
    const token = await s.invite('bob@lab.io');
    for (let i = 0; i < 10; i++) {
      await expect(
        connect(s.sshPort, s.gateway.fingerprint, { password: `wrong-${i}` }),
      ).rejects.toThrow();
    }
    await expect(connect(s.sshPort, s.gateway.fingerprint, { password: token })).rejects.toThrow(
      /authentication/i,
    );
  });
});
