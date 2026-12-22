/**
 * The server's side of sshgate's authorizer (ssh/sshgate.ts), spoken to directly on its Unix
 * socket: only requests with the right MAC, a fresh time and a new nonce get an answer, and
 * every answer carries a MAC sshgate checks. (The SSH tests cover the rest through sshgate.)
 */
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PgStore } from '@workspace/storage-remote';
import { createTestDatabase } from '@workspace/storage-remote/testing';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import { frameMac, GoGateway } from './ssh/sshgate';
import { testSshgate } from './ssh/test-sshgate';

const bin = testSshgate();
let dir: string;
let store: PgStore;
let gateway: GoGateway;
let socket: string;
let secret: Buffer;

beforeAll(async () => {
  if (!bin) return;
  dir = mkdtempSync(join(tmpdir(), 'workspace-sshgate-'));
  store = new PgStore(await createTestDatabase(inject('pgUrl')), { max: 2 });
  await store.migrate();
  gateway = new GoGateway({
    bin,
    port: 0,
    host: '127.0.0.1',
    hostKeyFile: join(dir, 'host-key'),
    upstream: () => ({ host: '127.0.0.1', port: 9 }),
    store,
  });
  await gateway.start();
  socket = gateway['socket'];
  secret = gateway['secret'];
});
afterAll(async () => {
  if (!bin) return;
  await gateway.close();
  await store.close();
  rmSync(dir, { recursive: true, force: true });
});

interface Signed {
  time?: string;
  nonce?: string;
  mac?: string;
}

function ask(path: string, body: object, signed: Signed = {}) {
  const payload = Buffer.from(JSON.stringify(body));
  const time = signed.time ?? String(Math.floor(Date.now() / 1000));
  const nonce = signed.nonce ?? randomBytes(16).toString('hex');
  const mac =
    signed.mac ??
    frameMac(secret, 'sshgate-req-v1', time, nonce, 'POST', path, payload).toString('hex');
  return new Promise<{ status: number; body: string; mac: string; nonce: string }>(
    (resolve, reject) => {
      const req = request(
        {
          socketPath: socket,
          path,
          method: 'POST',
          headers: { 'sshgate-time': time, 'sshgate-nonce': nonce, 'sshgate-mac': mac },
        },
        (res) => {
          let data = '';
          res.on('data', (chunk: Buffer) => (data += chunk.toString()));
          res.on('end', () =>
            resolve({
              status: res.statusCode ?? 0,
              body: data,
              mac: String(res.headers['sshgate-mac'] ?? ''),
              nonce,
            }),
          );
        },
      );
      req.on('error', reject);
      req.end(payload);
    },
  );
}

describe.skipIf(!bin)('the sshgate authorizer', () => {
  it('answers a signed request, with a MAC over its answer', async () => {
    const res = await ask('/v1/keys/by-fingerprint', { fingerprint: 'SHA256:nothing' });
    expect(res.status).toBe(200);
    expect(JSON.parse(res.body)).toEqual({ key: null });
    expect(res.mac).toBe(
      frameMac(secret, 'sshgate-res-v1', res.nonce, '200', Buffer.from(res.body)).toString('hex'),
    );
    const invite = await ask('/v1/invites/lookup', { tokenHash: '00'.repeat(32) });
    expect(JSON.parse(invite.body)).toEqual({ invite: null });
  });

  it('refuses a wrong MAC, a replayed nonce and a stale time', async () => {
    expect((await ask('/v1/keys/by-id', { id: 'x' }, { mac: '00'.repeat(32) })).status).toBe(401);
    const nonce = randomBytes(16).toString('hex');
    expect((await ask('/v1/keys/by-id', { id: 'x' }, { nonce })).status).toBe(200);
    expect((await ask('/v1/keys/by-id', { id: 'x' }, { nonce })).status).toBe(401);
    const old = String(Math.floor(Date.now() / 1000) - 120);
    expect((await ask('/v1/keys/by-id', { id: 'x' }, { time: old })).status).toBe(401);
    // Signed with another secret.
    const other = randomBytes(32);
    const time = String(Math.floor(Date.now() / 1000));
    const n2 = randomBytes(16).toString('hex');
    const forged = frameMac(
      other,
      'sshgate-req-v1',
      time,
      n2,
      'POST',
      '/v1/keys/by-id',
      Buffer.from('{"id":"x"}'),
    ).toString('hex');
    expect(
      (await ask('/v1/keys/by-id', { id: 'x' }, { time, nonce: n2, mac: forged })).status,
    ).toBe(401);
  });

  it('refuses a malformed invite lookup', async () => {
    expect((await ask('/v1/invites/lookup', { tokenHash: 'abc' })).status).toBe(400);
  });
});
