/**
 * Encrypted teamspaces through the hub, against a real server with E2E_TEAMSPACES on: two
 * computers (Ada's and Lin's), each with its hub and an app on it. The apps keep plain Yjs;
 * the server only ever gets sealed bytes for the teamspace's pages, and a key reaches Lin's
 * computer only from a device that has it (Ada's, on her next sync).
 */
import { createHash, randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadAddon } from '@workspace/native/node';
import {
  seedWorkspace,
  startTestServer,
  type SeededWorkspace,
  type TestServer,
} from '@workspace/server/testing';
import {
  PROTOCOL_VERSION,
  decodeServer,
  encodeClient,
  type ServerMessage,
  type SyncClient,
} from '@workspace/sync';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { hubRequest, type HubLink } from './client';
import { startHub, type RunningHub } from './server';
import { device } from './test-device';
import type { UpstreamStatus } from './upstream';

const core = loadAddon();

let server: TestServer;
let seed: SeededWorkspace;
let lin: { id: string; token: string };
const dirs: string[] = [];
const hubs: RunningHub[] = [];
const clients: SyncClient[] = [];

const until = async (done: () => boolean | Promise<boolean>, what = 'condition', ms = 20_000) => {
  const start = Date.now();
  while (!(await done())) {
    if (Date.now() - start > ms) throw new Error(`Timed out: ${what}`);
    await new Promise((r) => setTimeout(r, 20));
  }
};

async function api<T = Record<string, unknown>>(
  method: string,
  path: string,
  token: string,
  body?: object,
): Promise<T> {
  const res = await fetch(`${server.base}${path}`, {
    method,
    headers: {
      'x-workspace-client': 'test',
      authorization: `Bearer ${token}`,
      ...(body && { 'content-type': 'application/json' }),
    },
    body: body && JSON.stringify(body),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`${method} ${path}: ${res.status} ${text}`);
  return (text ? JSON.parse(text) : {}) as T;
}

beforeAll(async () => {
  if (!core) return;
  server = await startTestServer({ E2E_TEAMSPACES: 'on' });
  seed = await seedWorkspace(server.base);
  const signup = await fetch(`${server.base}/api/auth/signup`, {
    method: 'POST',
    headers: { 'x-workspace-client': 'test', 'content-type': 'application/json' },
    body: JSON.stringify({
      email: `lin-${process.pid}@example.test`,
      name: 'Lin',
      password: 'long password',
      client: 'desktop',
    }),
  }).then((r) => r.json() as Promise<{ token: string; user: { id: string } }>);
  lin = { id: signup.user.id, token: signup.token };
  const invite = await api<{ invites: { link: string }[] }>(
    'POST',
    `/api/workspaces/${seed.workspaceId}/invites`,
    seed.user.token,
    { emails: [`lin-${process.pid}@example.test`], role: 'member' },
  );
  const code = invite.invites[0]!.link.split('/invite/')[1]!;
  await api('POST', `/api/invites/${code}/accept`, lin.token);
}, 180_000);

afterAll(async () => {
  for (const c of clients) c.stop();
  for (const h of hubs) await h.close();
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
  await server?.stop();
});

/** A computer: its hub and an app on it, linked to the server with a device secret. */
async function computer(name: string, token: string) {
  const dir = mkdtempSync(join(tmpdir(), `workspace-hub-e2e-${name}-`));
  dirs.push(dir);
  const hub = await startHub({ dir, version: 'test', port: 0 });
  hubs.push(hub);
  const link: HubLink = {
    port: hub.port,
    token: hub.token,
    baseUrl: `http://127.0.0.1:${hub.port}`,
    version: 'test',
    pid: process.pid,
  };
  const ws = seed.workspaceId;
  const app = device(hub, ws, `${name}-app`);
  clients.push(app.client);
  app.client.start();
  await until(() => app.client.state.state === 'live', `${name}'s app live`);
  const status = () => hubRequest<UpstreamStatus>(link, 'GET', `/hub/status/${ws}`);
  await hubRequest(link, 'POST', `/hub/upstream/${ws}`, {
    server: server.base,
    token,
    deviceId: `${name}-hub`,
    deviceSecret: randomBytes(64).toString('base64'),
    deviceName: `${name}'s computer`,
  });
  const syncNow = async () => {
    const res = await fetch(`${link.baseUrl}/hub/sync/${ws}`, {
      method: 'POST',
      headers: { authorization: `Bearer ${hub.token}` },
    });
    const body = (await res.json()) as Record<string, unknown>;
    if (res.status !== 200) throw new Error(`Sync now: ${res.status} ${JSON.stringify(body)}`);
    return body as unknown as UpstreamStatus;
  };
  const fileUrl = (id: string) =>
    `${link.baseUrl}/api/workspaces/${seed.workspaceId}/files/${encodeURIComponent(id)}`;
  const putFile = (id: string, bytes: Uint8Array<ArrayBuffer>, name: string, mime: string) =>
    fetch(fileUrl(id), {
      method: 'PUT',
      headers: {
        authorization: `Bearer ${hub.token}`,
        'x-file-name': encodeURIComponent(name),
        'x-file-mime': mime,
      },
      body: bytes,
    });
  const getFile = (id: string) =>
    fetch(fileUrl(id), { headers: { authorization: `Bearer ${hub.token}` } });
  return { app, status, syncNow, putFile, getFile };
}

/** Everything a raw replica gets for a doc (as the server stores it). */
async function serverCopy(token: string, docId: string): Promise<Uint8Array[]> {
  const socket = new WebSocket(
    `${server.base.replace(/^http/, 'ws')}/api/sync/${seed.workspaceId}`,
    { headers: { authorization: `Bearer ${token}` } },
  );
  const received: ServerMessage[] = [];
  socket.on('message', (data) => received.push(decodeServer(new Uint8Array(data as Buffer))));
  await new Promise((resolve, reject) => socket.once('open', resolve).once('error', reject));
  socket.send(
    encodeClient({
      type: 'hello',
      protocol: PROTOCOL_VERSION,
      mode: 'replica',
      cursor: 0,
      deviceId: 'peek',
      known: [],
    }),
  );
  await until(() => received.some((m) => m.type === 'caught-up'), 'caught up');
  socket.close();
  return received.flatMap((m) =>
    m.type === 'updates' ? m.items.filter((i) => i.docId === docId).map((i) => i.update) : [],
  );
}

const contains = (haystack: Uint8Array, text: string) =>
  Buffer.from(haystack).includes(Buffer.from(text));

// CI builds the secure core first (WORKSPACE_NATIVE=required): there it must run, not skip.
describe.skipIf(!core && process.env.WORKSPACE_NATIVE !== 'required')(
  'Encrypted teamspace through the hub',
  () => {
    it('seals what goes to the server, waits for a key, and opens once one arrives', async () => {
      const vault = (
        await api<{ scope: { id: string } }>(
          'POST',
          `/api/workspaces/${seed.workspaceId}/teamspaces`,
          seed.user.token,
          { name: 'Vault', encrypted: true },
        )
      ).scope.id;
      const ada = await computer('ada', seed.user.token);
      const lab = await computer('lin', lin.token);

      // Ada writes a page in the teamspace (and one outside it); her first sync makes its key.
      ada.app.place('plans', vault);
      ada.app.doc('plans').getText('t').insert(0, 'Gripper torque limits');
      ada.app.doc('notes').getText('t').insert(0, 'Lunch at noon');
      await until(async () => (await ada.status()).pending >= 2, 'pending on Ada’s hub');
      const sent = await ada.syncNow();
      expect(sent).toMatchObject({ pending: 0, error: null });
      expect(sent.e2e).toMatchObject({ waiting: [], held: 0, broken: 0, error: null });

      // The server has only sealed bytes for the teamspace's page; the other page is plain.
      const stored = await serverCopy(seed.user.token, 'plans');
      expect(stored.length).toBeGreaterThan(0);
      expect(stored.every((u) => u[0] === 0xb1 && !contains(u, 'Gripper'))).toBe(true);
      expect((await serverCopy(seed.user.token, 'notes')).some((u) => contains(u, 'Lunch'))).toBe(
        true,
      );

      // Lin's computer syncs: the plain page arrives; the sealed one waits for a key.
      const first = await lab.syncNow();
      await until(() => lab.app.text('notes') === 'Lunch at noon', 'plain page on Lin’s computer');
      expect(first.e2e).toMatchObject({ waiting: [vault] });
      expect(first.e2e!.locked).toBeGreaterThan(0);
      expect(lab.app.text('plans')).toBe('');

      // Ada's next sync hands the key to Lin's device; Lin's next sync opens what waited.
      await ada.syncNow();
      const second = await lab.syncNow();
      await until(() => lab.app.text('plans') === 'Gripper torque limits', 'opened on Lin’s');
      expect((await lab.status()).e2e).toMatchObject({ waiting: [], locked: 0, broken: 0 });
      expect(second.error).toBeNull();

      // And back: Lin's edit goes sealed, and reaches Ada.
      lab.app.doc('plans').getText('t').insert(0, 'v2: ');
      await until(async () => (await lab.status()).pending > 0, 'pending on Lin’s hub');
      await lab.syncNow();
      await ada.syncNow();
      await until(
        () => ada.app.text('plans') === 'v2: Gripper torque limits',
        'Lin’s edit on Ada’s computer',
      );
      expect(
        (await serverCopy(seed.user.token, 'plans')).some(
          (u) => contains(u, 'v2') || contains(u, 'Gripper'),
        ),
      ).toBe(false);

      // An attachment on the teamspace's page goes up sealed (its name inside); Lin's hub
      // fetches it from the server when his app asks, opens it, and checks it.
      const bytes = new Uint8Array(200_000).map((_, i) => (i * 7) % 251);
      const fileId = `${createHash('sha256').update(bytes).digest('hex')}.pdf`;
      expect(
        (await ada.putFile(fileId, bytes, 'Torque curves.pdf', 'application/pdf')).status,
      ).toBe(201);
      ada.app.doc('plans').getMap('files').set('curves', fileId);
      await until(async () => (await ada.status()).pending > 0, 'file reference pending');
      expect(await ada.syncNow()).toMatchObject({ files: 1, error: null });
      // The server never got it under its plain id.
      const plainOnServer = await fetch(
        `${server.base}/api/workspaces/${seed.workspaceId}/files/${fileId}`,
        { headers: { authorization: `Bearer ${seed.user.token}` } },
      );
      expect(plainOnServer.status).toBe(404);
      await lab.syncNow();
      await until(() => lab.app.doc('plans').getMap('files').get('curves') === fileId, 'reference');
      const fetched = await lab.getFile(fileId);
      expect(fetched.status).toBe(200);
      expect(Buffer.from(await fetched.arrayBuffer()).equals(Buffer.from(bytes))).toBe(true);
      expect(decodeURIComponent(fetched.headers.get('x-file-name')!)).toBe('Torque curves.pdf');
      expect(fetched.headers.get('content-type')).toBe('application/pdf');

      // Lin loses the teamspace: Ada's next sync makes a new key (Lin's device never gets it),
      // and what Ada writes after is sealed under it.
      await api(
        'PUT',
        `/api/workspaces/${seed.workspaceId}/scopes/${vault}/access`,
        seed.user.token,
        { principal: 'workspace', role: null },
      );
      ada.app.doc('plans').getText('t').insert(0, 'v3: ');
      await until(async () => (await ada.status()).pending > 0, 'pending on Ada’s hub');
      expect(await ada.syncNow()).toMatchObject({ pending: 0, error: null });
      const devices = await api<{ devices: { id: string }[] }>(
        'GET',
        '/api/devices',
        seed.user.token,
      );
      const keys = await api<{ epoch: number; envelopes: { epoch: number }[] }>(
        'GET',
        `/api/workspaces/${seed.workspaceId}/scopes/${vault}/keys?device=${devices.devices[0]!.id}`,
        seed.user.token,
      );
      expect(keys.epoch).toBe(2);
      expect(keys.envelopes.map((e) => e.epoch).sort()).toEqual([1, 2]);
      expect((await lab.syncNow()).error).toBeNull();
      expect(await serverCopy(lin.token, 'plans')).toEqual([]);
    }, 180_000);
  },
);
