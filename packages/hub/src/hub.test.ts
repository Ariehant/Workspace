import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer, request as httpRequest } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SyncClient, type ClientStore, type OutboxEntry } from '@workspace/sync';
import { afterEach, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import * as Y from 'yjs';
import { ensureHub, findHub, hubRequest } from './client';
import { HUB_API, hubFilePath, lockPath, type HubFile } from './paths';
import { HubRunningError, startHub, type RunningHub } from './server';
import { HubStore } from './store';

const dirs: string[] = [];
const hubs: RunningHub[] = [];
const clients: SyncClient[] = [];
afterEach(async () => {
  for (const c of clients.splice(0)) c.stop();
  for (const h of hubs.splice(0)) await h.close();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const tempDir = () => {
  const dir = mkdtempSync(join(tmpdir(), 'workspace-hub-'));
  dirs.push(dir);
  return dir;
};

const until = async (done: () => boolean | Promise<boolean>, what = 'condition', ms = 10_000) => {
  const start = Date.now();
  while (!(await done())) {
    if (Date.now() - start > ms) throw new Error(`Timed out: ${what}`);
    await new Promise((r) => setTimeout(r, 10));
  }
};

async function hub(options: { idleMs?: number; dir?: string } = {}) {
  const h = await startHub({
    dir: options.dir ?? tempDir(),
    version: '1.2.3',
    port: 0,
    ...options,
  });
  hubs.push(h);
  return h;
}

const edit = (text: string) => {
  const doc = new Y.Doc();
  doc.getText('t').insert(0, text);
  return Y.encodeStateAsUpdate(doc);
};

/** A device (Yjs docs + outbox) syncing with the hub through a real socket. */
function device(h: RunningHub, workspaceId: string, deviceId: string) {
  const docs = new Map<string, Y.Doc>();
  let outbox: OutboxEntry[] = [];
  let cursor = 0;
  let next = 1;
  const REMOTE = Symbol('remote');
  const doc = (id: string) => {
    let d = docs.get(id);
    if (!d) {
      d = new Y.Doc();
      d.on('update', (update: Uint8Array, origin: unknown) => {
        if (origin === REMOTE) return;
        outbox.push({ localId: next++, docId: id, update });
        client.flush();
      });
      docs.set(id, d);
    }
    return d;
  };
  const store: ClientStore = {
    cursor: () => cursor,
    pending: (limit) => outbox.slice(0, limit),
    acknowledge: (ids) => {
      outbox = outbox.filter((e) => !ids.includes(e.localId));
    },
    applyRemote: (items, c) => {
      for (const item of items) Y.applyUpdate(doc(item.docId), item.update, REMOTE);
      cursor = c;
    },
  };
  const client = new SyncClient({
    store,
    deviceId,
    backoff: { minMs: 20, maxMs: 200 },
    connect: (handlers) => {
      const ws = new WebSocket(`ws://127.0.0.1:${h.port}/api/sync/${workspaceId}`, {
        headers: { authorization: `Bearer ${h.token}` },
      });
      ws.binaryType = 'nodebuffer';
      ws.on('open', () => handlers.onOpen());
      ws.on('message', (data) => handlers.onMessage(data as Buffer));
      ws.on('close', (code, reason) => handlers.onClose(code, reason.toString()));
      ws.on('error', () => {});
      return { send: (data) => ws.send(data), close: () => ws.close() };
    },
  });
  clients.push(client);
  return {
    client,
    doc,
    text: (id: string) => doc(id).getText('t').toString(),
    pending: () => outbox.length,
  };
}

/** A raw request, with any Host header (fetch won't send a made-up one). */
function raw(port: number, path: string, headers: Record<string, string>) {
  return new Promise<number>((resolve, reject) => {
    const req = httpRequest({ host: '127.0.0.1', port, path, headers }, (res) => {
      res.resume();
      resolve(res.statusCode ?? 0);
    });
    req.on('error', reject);
    req.end();
  });
}

describe('HubStore', () => {
  it('keeps a gapless log per workspace, merges a doc’s state and compacts', async () => {
    const store = new HubStore(join(tempDir(), 'hub.db'));
    await expect(
      store.append('w', [{ docId: 'a', data: edit('x'), deviceId: 'd' }]),
    ).rejects.toThrow(/No workspace/);
    store.ensureWorkspace('w', 'Lab');
    store.ensureWorkspace('v');
    expect(
      await store.append('w', [
        { docId: 'a', data: edit('one'), deviceId: 'd1' },
        { docId: 'b', data: edit('two'), deviceId: null },
      ]),
    ).toEqual([1, 2]);
    expect(await store.append('v', [{ docId: 'a', data: edit('v'), deviceId: 'd' }])).toEqual([1]);
    expect(await store.append('w', [{ docId: 'a', data: edit('three'), deviceId: 'd2' }])).toEqual([
      3,
    ]);
    expect((await store.since('w', 1, 10)).map((r) => [r.seq, r.docId, r.deviceId])).toEqual([
      [2, 'b', null],
      [3, 'a', 'd2'],
    ]);
    expect(await store.latest('w')).toBe(3);
    expect(await store.latest('nope')).toBe(0);
    const state = new Y.Doc();
    Y.applyUpdate(state, (await store.docState('w', 'a'))!);
    expect(state.getText('t').toString()).toContain('one');
    expect(state.getText('t').toString()).toContain('three');
    expect(store.workspaces()).toEqual([
      { id: 'w', name: 'Lab', latest: 3 },
      { id: 'v', name: '', latest: 1 },
    ]);

    expect(store.compact('w', 2)).toBe(1);
    const rows = await store.since('w', 0, 10);
    expect(rows.map((r) => [r.seq, r.docId, r.deviceId])).toEqual([
      [2, 'b', null],
      [4, 'a', null],
    ]);
    store.close();
  });
});

describe('the hub', () => {
  it('answers only with its token and a local Host, and writes hub.json for the apps', async () => {
    const dir = tempDir();
    const h = await hub({ dir });
    const file = JSON.parse(readFileSync(hubFilePath(dir), 'utf8')) as HubFile;
    expect(file).toMatchObject({ port: h.port, token: h.token, pid: process.pid, api: HUB_API });
    if (process.platform !== 'win32') expect(statSync(hubFilePath(dir)).mode & 0o777).toBe(0o600);

    const host = `127.0.0.1:${h.port}`;
    expect(await raw(h.port, '/hub/info', { host })).toBe(401);
    expect(await raw(h.port, '/hub/info', { host, authorization: 'Bearer wrong' })).toBe(401);
    // A page that rebinds a name to 127.0.0.1 can't get in, even with the token.
    expect(
      await raw(h.port, '/hub/info', {
        host: `evil.test:${h.port}`,
        authorization: `Bearer ${h.token}`,
      }),
    ).toBe(401);
    expect(await raw(h.port, '/hub/info', { host, authorization: `Bearer ${h.token}` })).toBe(200);
    expect(
      await raw(h.port, '/hub/info', {
        host: `localhost:${h.port}`,
        authorization: `Bearer ${h.token}`,
      }),
    ).toBe(200);

    const found = await findHub(dir);
    expect(found?.info).toMatchObject({ version: '1.2.3', workspaces: [] });
    // A second hub on the same directory refuses to start.
    await expect(startHub({ dir, version: 'x', port: 0 })).rejects.toBeInstanceOf(HubRunningError);
  });

  it('syncs the apps on this computer with each other, live', async () => {
    const h = await hub();
    const link = (await findHub(dirs[0]!))!.link;
    expect(await hubRequest(link, 'POST', '/hub/workspaces', { id: 'ws1', name: 'Lab' })).toEqual({
      id: 'ws1',
      latest: 0,
    });
    const desktop = device(h, 'ws1', 'desktop');
    const calendar = device(h, 'ws1', 'calendar');
    desktop.client.start();
    calendar.client.start();
    await until(
      () => desktop.client.state.state === 'live' && calendar.client.state.state === 'live',
      'live',
    );
    desktop.doc('page').getText('t').insert(0, 'Gearbox review');
    await until(() => calendar.text('page') === 'Gearbox review', 'reaches the other app');
    calendar.doc('page').getText('t').insert(0, 'Friday: ');
    await until(() => desktop.text('page') === 'Friday: Gearbox review', 'and back');
    expect(h.connections()).toBe(2);

    // A third app, later, catches up from the hub's log.
    const late = device(h, 'ws1', 'late');
    late.client.start();
    await until(() => late.text('page') === 'Friday: Gearbox review', 'catch-up');
    // Workspaces are kept apart.
    const other = device(h, 'ws2', 'other');
    other.client.start();
    await until(() => other.client.state.state === 'live', 'other live');
    expect(other.text('page')).toBe('');
    expect(h.store.workspaces().map((w) => w.id)).toEqual(['ws1', 'ws2']);
  });

  it('keeps attachments, at the server’s paths', async () => {
    const h = await hub();
    const base = `http://127.0.0.1:${h.port}/api/workspaces/ws1/files/f1`;
    const auth = { authorization: `Bearer ${h.token}` };
    expect((await fetch(base, { method: 'HEAD', headers: auth })).status).toBe(404);
    // Unknown workspace: nothing to attach to.
    expect(
      (await fetch(base, { method: 'PUT', headers: auth, body: new Uint8Array([1]) })).status,
    ).toBe(404);
    h.store.ensureWorkspace('ws1');
    const put = await fetch(base, {
      method: 'PUT',
      headers: {
        ...auth,
        'x-file-name': encodeURIComponent('Gear ratios.pdf'),
        'x-file-mime': 'application/pdf',
      },
      body: new Uint8Array([1, 2, 3, 4]),
    });
    expect(put.status).toBe(201);
    expect((await fetch(base, { method: 'HEAD', headers: auth })).status).toBe(200);
    const got = await fetch(base, { headers: auth });
    expect(got.headers.get('content-type')).toBe('application/pdf');
    expect(decodeURIComponent(got.headers.get('x-file-name')!)).toBe('Gear ratios.pdf');
    expect([...new Uint8Array(await got.arrayBuffer())]).toEqual([1, 2, 3, 4]);
  });

  it('shuts down once unused, removing hub.json and its lock', async () => {
    const dir = tempDir();
    let closed = false;
    const h = await startHub({
      dir,
      version: '1',
      port: 0,
      idleMs: 300,
      onClosed: () => (closed = true),
    });
    const d = device(h, 'ws1', 'desktop');
    d.client.start();
    await until(() => d.client.state.state === 'live', 'live');
    // Kept alive while an app is connected.
    await new Promise((r) => setTimeout(r, 600));
    expect(closed).toBe(false);
    d.client.stop();
    await until(() => closed, 'idle exit', 5_000);
    expect(existsSync(hubFilePath(dir))).toBe(false);
    expect(existsSync(lockPath(dir))).toBe(false);
    expect(await findHub(dir)).toBeNull();
    // Its log stays for next time.
    const again = await hub({ dir });
    expect(again.store.workspaces().map((w) => w.id)).toEqual(['ws1']);
  });

  it('takes over a lock left by a process that died', async () => {
    const dir = tempDir();
    writeFileSync(lockPath(dir), '999999999');
    const h = await hub({ dir });
    expect(readFileSync(lockPath(dir), 'utf8')).toBe(String(process.pid));
    expect(h.port).toBeGreaterThan(0);
  });
});

describe('ensureHub', () => {
  it('finds the running hub, or starts one and waits for it', async () => {
    const dir = tempDir();
    let spawned = 0;
    const spawn = () => {
      spawned++;
      void startHub({ dir, version: '9', port: 0 }).then((h) => hubs.push(h));
    };
    const link = await ensureHub({ dir, spawn });
    expect(spawned).toBe(1);
    expect(link.version).toBe('9');
    // The next app finds it.
    expect((await ensureHub({ dir, spawn })).port).toBe(link.port);
    expect(spawned).toBe(1);
  });

  it('asks a hub on another protocol to leave, then starts its own', async () => {
    const dir = tempDir();
    // An older app's hub: it answers, but on another hub API.
    let shutdowns = 0;
    const old = createServer((req, res) => {
      if (req.url === '/hub/shutdown') {
        shutdowns++;
        res.end('{"ok":true}');
        old.close();
        return;
      }
      res.setHeader('content-type', 'application/json');
      res.end(
        JSON.stringify({
          version: '0.1',
          api: HUB_API + 1,
          sync: 1,
          pid: 1,
          connections: 0,
          workspaces: [],
        }),
      );
    });
    await new Promise<void>((r) => old.listen(0, '127.0.0.1', () => r()));
    const oldPort = (old.address() as AddressInfo).port;
    writeFileSync(
      hubFilePath(dir),
      JSON.stringify({
        port: oldPort,
        token: 't',
        pid: 1,
        version: '0.1',
        api: HUB_API + 1,
        sync: 1,
      }),
    );
    const spawn = () => void startHub({ dir, version: 'new', port: 0 }).then((h) => hubs.push(h));
    const link = await ensureHub({ dir, spawn });
    expect(shutdowns).toBe(1);
    expect(link.version).toBe('new');
    expect(link.port).not.toBe(oldPort);
  });
});
