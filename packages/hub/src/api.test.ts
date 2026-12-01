/**
 * The hub's `/v1` API: what the calendar does with a workspace on this computer (find its
 * databases, read their rows, add and change events), with the desktop's app connected and
 * seeing each change live.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createPage, getPage } from '@workspace/core';
import { readDatabase } from '@workspace/database';
import type { SyncClient } from '@workspace/sync';
import { afterEach, describe, expect, it } from 'vitest';
import { LOCAL_API_DEVICE } from './api';
import { startHub, type RunningHub } from './server';
import { device } from './test-device';

const dirs: string[] = [];
const hubs: RunningHub[] = [];
const clients: SyncClient[] = [];
afterEach(async () => {
  for (const c of clients.splice(0)) c.stop();
  for (const h of hubs.splice(0)) await h.close();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const until = async (done: () => boolean | Promise<boolean>, what = 'condition', ms = 10_000) => {
  const start = Date.now();
  while (!(await done())) {
    if (Date.now() - start > ms) throw new Error(`Timed out: ${what}`);
    await new Promise((r) => setTimeout(r, 10));
  }
};

const ROBOTS = '0b5e7c1a-2f4d-4c6e-9a1b-3d5f7e9a1c2b';
type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

async function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'workspace-hub-api-'));
  dirs.push(dir);
  const hub = await startHub({ dir, version: 'test', port: 0 });
  hubs.push(hub);
  hub.store.ensureWorkspace('ws1', 'Robotics lab');
  // The desktop, with a page in its workspace.
  const desktop = device(hub, 'ws1', 'desktop');
  clients.push(desktop.client);
  desktop.client.start();
  await until(() => desktop.client.state.state === 'live', 'desktop live');
  createPage(desktop.doc('workspace'), { id: ROBOTS, title: 'Robots' });
  await until(async () => (await hub.store.docState('ws1', 'workspace')) !== null, 'tree stored');

  const v1 = async (
    method: string,
    path: string,
    body?: unknown,
    headers: Record<string, string> = {},
    workspace = 'ws1',
  ) => {
    const res = await fetch(`http://127.0.0.1:${hub.port}/w/${workspace}/v1${path}`, {
      method,
      headers: {
        authorization: `Bearer ${hub.token}`,
        'notion-version': '2022-06-28',
        ...(body !== undefined && { 'content-type': 'application/json' }),
        ...headers,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: res.status, body: (await res.json()) as Json };
  };
  return { hub, desktop, v1 };
}

describe('the local API', () => {
  it('lets an app find a database, add and change rows; the desktop sees them live', async () => {
    const { hub, desktop, v1 } = await setup();

    const me = await v1('GET', '/users/me');
    expect(me.status).toBe(200);
    expect(me.body).toMatchObject({
      type: 'bot',
      name: 'This computer',
      bot: { workspace_name: 'Robotics lab' },
    });

    const made = await v1('POST', '/databases', {
      parent: { page_id: ROBOTS },
      title: [{ text: { content: 'Builds' } }],
      properties: { Name: { title: {} }, When: { date: {} } },
    });
    expect(made.status).toBe(200);
    const databaseId = made.body.id as string;
    // In the desktop's page tree, live.
    await until(
      () => getPage(desktop.doc('workspace'), databaseId)?.kind === 'database',
      'database in the tree',
    );

    const search = await v1('POST', '/search', {
      filter: { property: 'object', value: 'database' },
    });
    expect((search.body.results as Json[]).map((r) => r.id)).toEqual([databaseId]);
    const database = await v1('GET', `/databases/${databaseId}`);
    expect(database.body.properties.When).toMatchObject({ type: 'date' });

    const row = await v1('POST', '/pages', {
      parent: { database_id: databaseId },
      properties: {
        Name: { title: [{ text: { content: 'Gearbox review' } }] },
        When: { date: { start: '2026-12-03T10:00:00.000Z' } },
      },
    });
    expect(row.status).toBe(200);
    const rowId = row.body.id as string;
    await until(
      () => readDatabase(desktop.doc(databaseId)).rows.some((r) => r.title === 'Gearbox review'),
      'row on the desktop',
    );

    const moved = await v1('PATCH', `/pages/${rowId}`, {
      properties: { When: { date: { start: '2026-12-04T09:30:00.000Z' } } },
    });
    expect(moved.body.properties.When.date.start).toBe('2026-12-04T09:30:00.000+00:00');
    const query = await v1('POST', `/databases/${databaseId}/query`, {});
    expect(query.body.results).toHaveLength(1);
    expect(query.body.results[0].properties.When.date.start).toBe('2026-12-04T09:30:00.000+00:00');

    // Stored as this computer's changes (they go to a server on Sync now), not the server's.
    const rows = await hub.store.since('ws1', 0, 1000);
    expect(rows.some((r) => r.docId === databaseId && r.deviceId === LOCAL_API_DEVICE)).toBe(true);

    // And the desktop's own edits reach the API.
    createPage(desktop.doc('workspace'), { title: 'Wiring' });
    await until(
      async () =>
        ((await v1('POST', '/search', { query: 'Wiring' })).body.results as Json[]).length === 1,
      'desktop page found',
    );
  });

  it('answers like the server when something is off', async () => {
    const { hub, v1 } = await setup();
    expect((await v1('GET', '/users/me', undefined, {}, 'nope')).body.code).toBe(
      'object_not_found',
    );
    const noVersion = await fetch(`http://127.0.0.1:${hub.port}/w/ws1/v1/users/me`, {
      headers: { authorization: `Bearer ${hub.token}` },
    });
    expect(noVersion.status).toBe(400);
    expect(((await noVersion.json()) as Json).code).toBe('missing_version');
    expect((await v1('GET', '/blocks/x')).body.code).toBe('invalid_request_url');
    expect((await v1('GET', `/pages/${ROBOTS.replace('0b', '0c')}`)).status).toBe(404);
    // Without the hub's token: nothing.
    const anonymous = await fetch(`http://127.0.0.1:${hub.port}/w/ws1/v1/users/me`, {
      headers: { 'notion-version': '2022-06-28' },
    });
    expect(anonymous.status).toBe(401);
  });
});
