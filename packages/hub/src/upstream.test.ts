/**
 * Sync now, against a real Workspace server: two computers, each with its own hub and an app
 * on it, see each other's changes only after syncing.
 */
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  seedWorkspace,
  startTestServer,
  type SeededWorkspace,
  type TestServer,
} from '@workspace/server/testing';
import type { SyncClient } from '@workspace/sync';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { hubRequest, type HubLink } from './client';
import { startHub, type RunningHub } from './server';
import { device } from './test-device';
import type { UpstreamStatus } from './upstream';

let server: TestServer;
let seed: SeededWorkspace;
const dirs: string[] = [];
const hubs: RunningHub[] = [];
const clients: SyncClient[] = [];

beforeAll(async () => {
  server = await startTestServer();
  seed = await seedWorkspace(server.base);
}, 180_000);

afterAll(async () => {
  for (const c of clients) c.stop();
  for (const h of hubs) await h.close();
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
  await server?.stop();
});

const until = async (done: () => boolean | Promise<boolean>, what = 'condition', ms = 20_000) => {
  const start = Date.now();
  while (!(await done())) {
    if (Date.now() - start > ms) throw new Error(`Timed out: ${what}`);
    await new Promise((r) => setTimeout(r, 20));
  }
};

/** A computer: its hub, an app on it, linked to the test server. */
async function computer(name: string) {
  const dir = mkdtempSync(join(tmpdir(), `workspace-hub-${name}-`));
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
  const linkTo = (token = seed.user.token) =>
    hubRequest<UpstreamStatus>(link, 'POST', `/hub/upstream/${ws}`, {
      server: server.base,
      token,
      deviceId: `${name}-hub`,
    });
  const syncNow = async () => {
    const res = await fetch(`${link.baseUrl}/hub/sync/${ws}`, {
      method: 'POST',
      headers: { authorization: `Bearer ${hub.token}` },
    });
    return { status: res.status, body: (await res.json()) as Record<string, unknown> };
  };
  return { hub, link, app, status, linkTo, syncNow };
}

describe('Sync now', () => {
  it('sends and receives changes only when asked, attachments included', async () => {
    const a = await computer('laptop');
    const b = await computer('robot-pc');

    // Not linked to a server yet: nothing to sync with.
    expect((await a.syncNow()).status).toBe(409);
    await a.linkTo();
    await b.linkTo();

    // Made on the laptop: on its hub, waiting; the server and the other computer don't have it.
    a.app.doc('page-1').getText('t').insert(0, 'Gearbox review');
    await until(async () => (await a.status()).pending > 0, 'pending on the laptop');
    const before = await b.syncNow();
    expect(before.status).toBe(200);
    expect(b.app.text('page-1')).toBe('');

    // The laptop syncs: everything goes up.
    const sent = await a.syncNow();
    expect(sent.status).toBe(200);
    expect(sent.body).toMatchObject({ pending: 0, error: null });
    expect(sent.body.pushed).toBeGreaterThan(0);
    expect((await a.status()).lastSyncedAt).toEqual(expect.any(Number));

    // The other computer syncs: it arrives, and reaches its app live.
    const got = await b.syncNow();
    expect(got.body.pulled).toBeGreaterThan(0);
    await until(() => b.app.text('page-1') === 'Gearbox review', 'arrives on the robot PC');
    // The server's scopes reach the apps (their sections).
    await until(() => b.app.scopes().length > 0, 'scopes passed on');

    // And back: the robot PC's edit reaches the laptop on its next sync, not before.
    b.app.doc('page-1').getText('t').insert(0, 'Friday: ');
    await until(async () => (await b.status()).pending > 0, 'pending on the robot PC');
    expect(a.app.text('page-1')).toBe('Gearbox review');
    await b.syncNow();
    await a.syncNow();
    await until(() => a.app.text('page-1') === 'Friday: Gearbox review', 'back on the laptop');
    expect((await a.status()).pending).toBe(0);

    // An attachment kept on the laptop's hub goes up on sync, and the robot PC's hub fetches
    // it from the server when an app asks.
    // Attachments are named by their content's hash, as the apps store them.
    const bytes = new Uint8Array([7, 8, 9]);
    const fileId = `${createHash('sha256').update(bytes).digest('hex')}.pdf`;
    const file = (h: HubLink) => `${h.baseUrl}/api/workspaces/${seed.workspaceId}/files/${fileId}`;
    const put = await fetch(file(a.link), {
      method: 'PUT',
      headers: {
        authorization: `Bearer ${a.link.token}`,
        'x-file-name': encodeURIComponent('Gear ratios.pdf'),
        'x-file-mime': 'application/pdf',
      },
      body: bytes,
    });
    expect(put.status).toBe(201);
    const withFile = await a.syncNow();
    expect(withFile.body).toMatchObject({ files: 1 });
    // Nothing left in the line once it went.
    expect((await a.status()).transfers).toMatchObject({
      active: [],
      retrying: [],
      queued: { up: 0, down: 0 },
    });
    const fetched = await fetch(file(b.link), {
      headers: { authorization: `Bearer ${b.link.token}` },
    });
    expect(fetched.status).toBe(200);
    expect([...new Uint8Array(await fetched.arrayBuffer())]).toEqual([7, 8, 9]);
    expect(decodeURIComponent(fetched.headers.get('x-file-name')!)).toBe('Gear ratios.pdf');
  }, 120_000);

  it('says so when the token is no longer good', async () => {
    const c = await computer('old-laptop');
    await c.linkTo('not-a-real-token');
    c.app.doc('page-2').getText('t').insert(0, 'x');
    await until(async () => (await c.status()).pending > 0, 'pending');
    const result = await c.syncNow();
    expect(result.status).toBe(401);
    expect(result.body.error).toBe('unauthorized');
    expect((await c.status()).error).toMatch(/sign in again/);
    // Nothing was lost: it's still waiting.
    expect((await c.status()).pending).toBeGreaterThan(0);
  }, 60_000);

  it('stops while the app pauses syncing (unlinked), and goes on when it links again', async () => {
    const d = await computer('paused-laptop');
    await d.linkTo();
    expect((await d.status()).linked).toBe(true);
    const unlinked = await hubRequest<UpstreamStatus>(
      d.link,
      'DELETE',
      `/hub/upstream/${seed.workspaceId}`,
    );
    expect(unlinked.linked).toBe(false);
    d.app.doc('page-3').getText('t').insert(0, 'kept here while paused');
    await until(async () => (await d.status()).pending > 0, 'pending');
    // Nothing goes to the server while unlinked.
    expect((await d.syncNow()).status).toBe(409);
    expect((await d.status()).pending).toBeGreaterThan(0);
    await d.linkTo();
    expect((await d.syncNow()).body).toMatchObject({ pending: 0, error: null });
  }, 60_000);
});
