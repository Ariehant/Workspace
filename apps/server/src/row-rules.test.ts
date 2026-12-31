/**
 * Row and field rules, enforced by the server. Real server, real Postgres, real sockets.
 *
 * Ada (owner) has the database "tasks": an Assignee (person) and a Salary column; row "r1"
 * is Lin's, "r2" is Bob's, each with a page. She shares "tasks" with Lin, a guest, as "can
 * edit content", then sets rules: others see only rows assigned to them, Salary is hidden.
 * Lin's devices must never get Bob's row, its page or any salary.
 */
import { unzipSync } from 'fflate';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { createPage, projectionDocId } from '@workspace/core';
import {
  addProperty,
  addRow,
  initDatabase,
  readDatabase,
  setCell,
  setRowTitle,
} from '@workspace/database';
import { PgStore } from '@workspace/storage-remote';
import { createTestDatabase } from '@workspace/storage-remote/testing';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import * as Y from 'yjs';
import { buildServer } from './app';
import { loadConfig } from './config';
import { FsStorage } from './files';
import { TestDevice } from './sync/test-client';

const TASKS = '7a5c0000-0000-4000-8000-000000000001';
const R1 = '7a5c0000-0000-4000-8000-000000000002';
const R2 = '7a5c0000-0000-4000-8000-000000000003';

let dir: string;
const cleanups: (() => Promise<unknown> | void)[] = [];
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'workspace-rules-'));
});
afterAll(async () => {
  for (const cleanup of cleanups.reverse()) await cleanup();
  rmSync(dir, { recursive: true, force: true });
});

const until = async (done: () => boolean | Promise<boolean>, what: string, ms = 10_000) => {
  const start = Date.now();
  while (!(await done())) {
    if (Date.now() - start > ms) throw new Error(`Timed out: ${what}`);
    await new Promise((r) => setTimeout(r, 10));
  }
};

/**
 * Everything a device holds, as text (to look for what it must not have). That's ids too
 * (members, rows, properties), whose hex digits can spell a short number by chance ("9999" in a
 * member's id once), so the secret numbers here are long ones.
 */
const everything = (d: TestDevice) =>
  [...(d as unknown as { docs: Map<string, Y.Doc> }).docs.values()]
    .map((doc) => new TextDecoder().decode(Y.encodeStateAsUpdate(doc)))
    .join('\n');

async function world() {
  const store = new PgStore(await createTestDatabase(inject('pgUrl')), { max: 8 });
  await store.migrate();
  const config = loadConfig({
    DATABASE_URL: 'postgres://unused',
    LOG_LEVEL: 'silent',
    FILES_DIR: dir,
    SIGNUP: 'open',
    PUBLIC_URL: 'http://app.test',
  });
  const app = buildServer({ config, store, files: new FsStorage(dir), mailer: null });
  await app.listen({ host: '127.0.0.1', port: 0 });
  const port = (app.server.address() as AddressInfo).port;
  cleanups.push(
    () => app.close(),
    () => store.close(),
  );
  const call = async (method: string, url: string, token: string, payload?: object) => {
    const res = await app.inject({
      method: method as 'GET',
      url,
      payload,
      headers: { authorization: `Bearer ${token}` },
    });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    return { status: res.statusCode, body: res.json() as Record<string, any> };
  };
  const signup = async (name: string) => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/auth/signup',
      headers: { 'x-workspace-client': 'test' },
      payload: { email: `${name}@lab.io`, name, password: 'long password', client: 'desktop' },
    });
    return { token: res.json().token as string, id: res.json().user.id as string };
  };
  const ada = await signup('ada');
  const lin = await signup('lin');
  const ws = (await call('POST', '/api/workspaces', ada.token, { name: 'Lab' })).body.workspace
    .id as string;
  const invite = await call('POST', `/api/workspaces/${ws}/invites`, ada.token, {
    emails: ['lin@lab.io'],
    role: 'guest',
  });
  const token = (invite.body.invites[0].link as string).split('/invite/')[1];
  expect((await call('POST', `/api/invites/${token}/accept`, lin.token)).status).toBe(200);

  const url = `ws://127.0.0.1:${port}/api/sync/${ws}`;
  const device = (deviceId: string, token: string) => {
    const d = new TestDevice({ url, token, deviceId });
    cleanups.push(() => d.client.stop());
    return d;
  };
  const live = (d: TestDevice) => until(() => d.client.state.state === 'live', 'live');
  const settled = (d: TestDevice) => until(() => d.outbox.length === 0, 'outbox sent');

  const a = device('ada-1', ada.token);
  a.client.start();
  await live(a);
  const T = (await call('GET', `/api/workspaces/${ws}/scopes`, ada.token)).body
    .defaultScopeId as string;
  createPage(a.doc('workspace'), { id: TASKS, title: 'Tasks', kind: 'database' });
  const db = a.doc(TASKS);
  initDatabase(db, { databaseId: TASKS });
  const assignee = addProperty(db, { name: 'Assignee', type: 'person' });
  const salary = addProperty(db, { name: 'Salary', type: 'number' });
  const note = addProperty(db, { name: 'Note', type: 'text' });
  addRow(db, {
    id: R1,
    actor: ada.id,
    title: 'Lin task',
    values: { [assignee]: [lin.id], [salary]: 424242424, [note]: 'for Lin' },
  });
  addRow(db, {
    id: R2,
    actor: ada.id,
    title: 'Bob secret task',
    values: { [assignee]: ['bob'], [salary]: 987654321, [note]: 'for Bob' },
  });
  a.doc(R1).getText('t').insert(0, 'Lin page');
  a.doc(R2).getText('t').insert(0, 'Bob private page');
  await settled(a);
  const shared = await call('POST', `/api/workspaces/${ws}/pages/${TASKS}/share`, ada.token, {
    scope: T,
  });
  expect(shared.status).toBe(201);
  const D = shared.body.scope as { id: string };
  expect(
    (
      await call('PUT', `/api/workspaces/${ws}/scopes/${D.id}/access`, ada.token, {
        principal: `user:${lin.id}`,
        role: 'content',
      })
    ).status,
  ).toBe(200);

  const state = async (docId: string) => {
    const doc = new Y.Doc();
    const update = await store.docState(ws, docId);
    if (update) Y.applyUpdate(doc, update);
    return doc;
  };
  const rules = (body: object, as = ada.token) =>
    call('PUT', `/api/workspaces/${ws}/databases/${TASKS}/rules`, as, body);
  return {
    app,
    store,
    ws,
    call,
    device,
    live,
    settled,
    state,
    a,
    ada,
    lin,
    assignee,
    salary,
    note,
    rules,
  };
}

describe('row and field rules', () => {
  it('a restricted person’s devices only ever get their rows and the fields they may see', async () => {
    const w = await world();
    // Lin may not set rules; Ada may.
    expect((await w.rules({ rows: [w.assignee], hidden: [w.salary] }, w.lin.token)).status).toBe(
      403,
    );
    const set = await w.rules({ rows: [w.assignee], hidden: [w.salary] });
    expect(set.status).toBe(200);
    expect(set.body.rules).toEqual({ rows: [w.assignee], hidden: [w.salary], exempt: [] });
    const asLin = await w.call(
      'GET',
      `/api/workspaces/${w.ws}/databases/${TASKS}/rules`,
      w.lin.token,
    );
    expect(asLin.body).toEqual({ rules: null, restricted: true, canManage: false });

    const l = w.device('lin-1', w.lin.token);
    l.client.start();
    await w.live(l);
    await until(() => readDatabase(l.doc(TASKS)).rows.length > 0, 'Lin gets her rows');
    const seen = readDatabase(l.doc(TASKS));
    expect(seen.rows.map((r) => r.id)).toEqual([R1]);
    expect(seen.properties.map((p) => p.id)).not.toContain(w.salary);
    await until(() => l.text(R1) === 'Lin page', 'her row’s page');
    expect(l.has(R2)).toBe(false);
    const held = everything(l);
    for (const secret of ['Bob secret task', 'Bob private page', 'for Bob', 'Salary']) {
      expect(held).not.toContain(secret);
    }

    // Her edits land in the database; the salary stays.
    setRowTitle(l.doc(TASKS), R1, 'Lin task (done)', w.lin.id);
    setCell(l.doc(TASKS), R1, w.note, 'finished', w.lin.id);
    await w.settled(l);
    await until(async () => {
      const row = readDatabase(await w.state(TASKS)).rows.find((r) => r.id === R1);
      return row?.title === 'Lin task (done)' && row.values[w.note] === 'finished';
    }, 'her edit in the database');
    const real = readDatabase(await w.state(TASKS)).rows.find((r) => r.id === R1)!;
    expect(real.values[w.salary]).toBe(424242424);
    // Ada sees it on her device too.
    await until(
      () => readDatabase(w.a.doc(TASKS)).rows.find((r) => r.id === R1)?.title === 'Lin task (done)',
      'Ada sees Lin’s edit',
    );

    // A value she can't see can't be written through her copy.
    setCell(l.doc(TASKS), R1, w.salary, 1, w.lin.id);
    await w.settled(l);
    await new Promise((r) => setTimeout(r, 300));
    expect(readDatabase(await w.state(TASKS)).rows.find((r) => r.id === R1)!.values[w.salary]).toBe(
      424242424,
    );

    // Bob's row given to Lin: it, and its page, come to her device.
    setCell(w.a.doc(TASKS), R2, w.assignee, [w.lin.id], w.ada.id);
    await w.settled(w.a);
    await until(() => readDatabase(l.doc(TASKS)).rows.some((r) => r.id === R2), 'r2 arrives');
    await until(() => l.text(R2) === 'Bob private page', 'its page arrives');
    expect(everything(l)).not.toContain('987654321');

    // Taken back: the row and its page leave her device.
    setCell(w.a.doc(TASKS), R2, w.assignee, ['bob'], w.ada.id);
    await w.settled(w.a);
    await until(() => !readDatabase(l.doc(TASKS)).rows.some((r) => r.id === R2), 'r2 leaves');
    await until(() => !l.has(R2), 'its page leaves');

    // Nobody else ever reads Lin's projection.
    const projection = projectionDocId(TASKS, w.lin.id);
    expect(w.a.has(projection)).toBe(false);
  });

  it('a device that had the whole database gets it replaced; rules removed bring it back', async () => {
    const w = await world();
    const l = w.device('lin-2', w.lin.token);
    l.client.start();
    await w.live(l);
    await until(() => l.text(R2) === 'Bob private page', 'everything, before rules');
    expect(readDatabase(l.doc(TASKS)).rows).toHaveLength(2);

    // Rules set while it's connected: the whole database and Bob's page go.
    expect((await w.rules({ rows: [w.assignee], hidden: [w.salary] })).status).toBe(200);
    await until(() => readDatabase(l.doc(TASKS)).rows.length === 1, 'only her row');
    await until(() => !l.has(R2), 'Bob’s page is taken away');
    expect(everything(l)).not.toContain('987654321');

    // Reconnecting doesn't take it away again (her offline edits would go with it).
    l.client.stop();
    setCell(l.doc(TASKS), R1, w.note, 'offline edit', w.lin.id);
    l.client.start();
    await w.live(l);
    await w.settled(l);
    await until(async () => {
      const row = readDatabase(await w.state(TASKS)).rows.find((r) => r.id === R1);
      return row?.values[w.note] === 'offline edit';
    }, 'the offline edit arrives');

    // No rules: the whole database again.
    expect((await w.rules({ rows: [], hidden: [] })).status).toBe(200);
    await until(() => readDatabase(l.doc(TASKS)).rows.length === 2, 'every row again');
    await until(() => l.text(R2) === 'Bob private page', 'Bob’s page again');
  });

  it('the API, search and exports follow the rules', async () => {
    const w = await world();
    expect((await w.rules({ rows: [w.assignee], hidden: [w.salary] })).status).toBe(200);
    // Row pages Lin doesn't see: not found.
    const loc = await w.call('GET', `/api/workspaces/${w.ws}/pages/${R2}/location`, w.lin.token);
    expect(loc.status).toBe(404);
    await w.app.indexer.run(w.ws);
    const search = await w.call('GET', `/api/workspaces/${w.ws}/search?q=task`, w.lin.token);
    const ids = (search.body.results as { id: string }[]).map((r) => r.id);
    expect(ids).toContain(R1);
    expect(ids).not.toContain(R2);
    // Salaries aren't searchable at all.
    const pay = await w.call('GET', `/api/workspaces/${w.ws}/search?q=424242424`, w.ada.token);
    expect(pay.body.results).toEqual([]);
    // History: whole snapshots of the database, Bob's page: not for her; her row's page is.
    const history = (doc: string) =>
      w.call('GET', `/api/workspaces/${w.ws}/docs/${doc}/versions`, w.lin.token);
    expect((await history(TASKS)).status).toBe(404);
    expect((await history(R2)).status).toBe(404);
    expect((await history(R1)).status).toBe(200);
    // Her export of everything: her row and its page; no salaries, no Bob.
    const res = await w.app.inject({
      method: 'POST',
      url: `/api/workspaces/${w.ws}/export`,
      payload: { format: 'markdown' },
      headers: { authorization: `Bearer ${w.lin.token}` },
    });
    expect(res.statusCode).toBe(200);
    const files = unzipSync(new Uint8Array(res.rawPayload));
    const zipped = Object.entries(files)
      .map(([path, bytes]) => `${path}\n${new TextDecoder().decode(bytes)}`)
      .join('\n');
    expect(zipped).toContain('Lin task');
    for (const secret of [
      'Bob secret task',
      'Bob private page',
      'Salary',
      '424242424',
      '987654321',
    ]) {
      expect(zipped).not.toContain(secret);
    }
  });

  it('My tasks lists the rows assigned to them, as the rules let them see', async () => {
    const w = await world();
    const db = w.a.doc(TASKS);
    const due = addProperty(db, { name: 'Due', type: 'date' });
    const reviewer = addProperty(db, { name: 'Reviewer', type: 'person' });
    setCell(db, R1, due, { start: '2026-12-22' }, w.ada.id);
    setCell(db, R2, reviewer, [w.lin.id], w.ada.id);
    await w.settled(w.a);
    const mine = async (token: string) => {
      await w.app.indexer.run(w.ws);
      const res = await w.call('GET', `/api/workspaces/${w.ws}/my-tasks`, token);
      expect(res.status).toBe(200);
      return res.body.tasks as { rowId: string; title: string; due: string | null }[];
    };
    // No rules: assigned through either property, dated first.
    expect((await mine(w.lin.token)).map((t) => [t.title, t.due])).toEqual([
      ['Lin task', '2026-12-22'],
      ['Bob secret task', null],
    ]);
    expect(await mine(w.ada.token)).toEqual([]);

    // Others see only rows assigned to them (Assignee); Due is hidden: Bob's row (hers to
    // review) isn't listed, and her row's date isn't shown.
    expect((await w.rules({ rows: [w.assignee], hidden: [w.salary, due] })).status).toBe(200);
    expect(await mine(w.lin.token)).toEqual([
      {
        rowId: R1,
        title: 'Lin task',
        icon: null,
        databaseId: TASKS,
        databaseTitle: 'Tasks',
        due: null,
        done: false,
        status: null,
      },
    ]);
    // Not in a workspace: nothing.
    const other = await w.call('GET', `/api/workspaces/${randomUUID()}/my-tasks`, w.lin.token);
    expect(other.status).toBe(404);
  });

  it('integrations and AI agents (the REST API, MCP) read a ruled database as its projection', async () => {
    const w = await world();
    const made = await w.call('POST', `/api/workspaces/${w.ws}/integrations`, w.ada.token, {
      name: 'Bot',
    });
    const bot = { id: made.body.integration.id as string, token: made.body.token as string };
    const scopes = (await w.call('GET', `/api/workspaces/${w.ws}/scopes`, w.ada.token)).body
      .scopes as { id: string; kind: string }[];
    const D = scopes.find((s) => s.kind === 'shared')!;
    const granted = await w.call(
      'PUT',
      `/api/workspaces/${w.ws}/scopes/${D.id}/access`,
      w.ada.token,
      {
        principal: `user:${bot.id}`,
        role: 'content',
      },
    );
    expect(granted.status).toBe(200);
    const v1 = async (method: string, url: string, payload?: object) => {
      const res = await w.app.inject({
        method: method as 'GET',
        url: `/v1${url}`,
        payload,
        headers: { authorization: `Bearer ${bot.token}`, 'notion-version': '2022-06-28' },
      });
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      return { status: res.statusCode, body: res.json() as Record<string, any>, text: res.body };
    };
    // Before rules: everything.
    const before = await v1('POST', `/databases/${TASKS}/query`, {});
    expect(before.body.results).toHaveLength(2);

    expect((await w.rules({ rows: [w.assignee], hidden: [w.salary] })).status).toBe(200);
    // Nothing is assigned to the bot: no rows, and no salary column.
    const none = await v1('POST', `/databases/${TASKS}/query`, {});
    expect(none.body.results).toEqual([]);
    const schema = await v1('GET', `/databases/${TASKS}`);
    expect(Object.keys(schema.body.properties)).not.toContain('Salary');

    // Assigned one row: that row only, without its salary; Bob's row and page aren't there.
    setCell(w.a.doc(TASKS), R1, w.assignee, [w.lin.id, bot.id], w.ada.id);
    await w.settled(w.a);
    await until(async () => {
      const q = await v1('POST', `/databases/${TASKS}/query`, {});
      return q.body.results?.length === 1;
    }, 'the bot sees its row');
    const one = await v1('POST', `/databases/${TASKS}/query`, {});
    expect(one.body.results[0].id).toBe(R1);
    expect(one.text).not.toContain('424242424');
    expect(one.text).not.toContain('Salary');
    expect((await v1('GET', `/pages/${R2}`)).status).toBe(404);
    expect((await v1('GET', `/blocks/${R2}/children`)).status).toBe(404);
    const found = await v1('POST', '/search', { query: 'task' });
    expect(found.text).not.toContain('Bob secret task');

    // It edits what it sees; a salary can't be written.
    const edited = await v1('PATCH', `/pages/${R1}`, {
      properties: { Note: { rich_text: [{ text: { content: 'by bot' } }] } },
    });
    expect(edited.status).toBe(200);
    const pay = await v1('PATCH', `/pages/${R1}`, { properties: { Salary: { number: 1 } } });
    expect(pay.status).toBeGreaterThanOrEqual(400);
    const real = readDatabase(await w.state(TASKS)).rows.find((r) => r.id === R1)!;
    expect(real.values[w.note]).toBe('by bot');
    expect(real.values[w.salary]).toBe(424242424);
  });
});
