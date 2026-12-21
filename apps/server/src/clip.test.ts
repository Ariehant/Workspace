/**
 * The web clipper's routes (`/api/clip`), against a real server and Postgres. Gus, a guest who
 * may add rows to Ada's "Reading list" (and only read "Ideas"), connects the clipper with OAuth
 * (PKCE, `resource=<server>/api/clip`) and saves an article into it.
 */
import { createHash, randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { PAGE_CONTENT_FIELD, createPage } from '@workspace/core';
import { addProperty, initDatabase, readDatabase } from '@workspace/database';
import { PgStore } from '@workspace/storage-remote';
import { createTestDatabase } from '@workspace/storage-remote/testing';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import * as Y from 'yjs';
import { buildServer } from './app';
import { loadConfig } from './config';
import { FsStorage } from './files';
import { TestDevice } from './sync/test-client';

let dir: string;
const cleanups: (() => Promise<unknown> | void)[] = [];
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'workspace-clip-'));
});
afterAll(async () => {
  for (const cleanup of cleanups.reverse()) await cleanup();
  rmSync(dir, { recursive: true, force: true });
});

type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

const until = async (done: () => boolean | Promise<boolean>, what: string, ms = 10_000) => {
  const start = Date.now();
  while (!(await done())) {
    if (Date.now() - start > ms) throw new Error(`Timed out: ${what}`);
    await new Promise((r) => setTimeout(r, 10));
  }
};

const BASE = 'http://app.test';
const REDIRECT = 'https://abcdefghijklmnop.chromiumapp.org/';
const EXTENSION = 'chrome-extension://abcdefghijklmnop';
const READING = '7a1c0000-0000-4000-8000-000000000001';
const IDEAS = '7a1c0000-0000-4000-8000-000000000002';
const SECRET = '7a1c0000-0000-4000-8000-000000000003';

/** The clipper's sign-in: register, consent (as the person in their browser), token. */
async function signIn(app: FastifyInstance, session: string, workspace: string, resource: string) {
  const registered = await app.inject({
    method: 'POST',
    url: '/oauth/register',
    payload: { client_name: 'Workspace Clipper', redirect_uris: [REDIRECT] },
  });
  expect(registered.statusCode).toBe(201);
  const clientId = registered.json().client_id as string;
  const verifier = randomBytes(32).toString('base64url');
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  const query = new URLSearchParams({
    response_type: 'code',
    client_id: clientId,
    redirect_uri: REDIRECT,
    state: 's1',
    code_challenge: challenge,
    code_challenge_method: 'S256',
    resource,
  });
  const page = await app.inject({
    method: 'GET',
    url: `/oauth/authorize?${query}`,
    headers: { cookie: `ws_session=${session}` },
  });
  expect(page.statusCode).toBe(200);
  const csrf = page.cookies.find((c) => c.name === 'ws_oauth_csrf')!.value;
  const answer = await app.inject({
    method: 'POST',
    url: '/oauth/authorize',
    headers: {
      cookie: `ws_session=${session}; ws_oauth_csrf=${csrf}`,
      'content-type': 'application/x-www-form-urlencoded',
    },
    payload: new URLSearchParams({
      ...Object.fromEntries(query),
      csrf,
      workspace,
      access: 'write',
      decision: 'allow',
    }).toString(),
  });
  expect(answer.statusCode).toBe(303);
  const code = new URL(answer.headers.location as string).searchParams.get('code')!;
  const token = await app.inject({
    method: 'POST',
    url: '/oauth/token',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    payload: new URLSearchParams({
      grant_type: 'authorization_code',
      code,
      code_verifier: verifier,
      client_id: clientId,
      redirect_uri: REDIRECT,
      resource,
    }).toString(),
  });
  expect(token.statusCode).toBe(200);
  return { page: page.body, token: token.json().access_token as string };
}

async function world() {
  const store = new PgStore(await createTestDatabase(inject('pgUrl')), { max: 8 });
  await store.migrate();
  const config = loadConfig({
    DATABASE_URL: 'postgres://unused',
    LOG_LEVEL: 'silent',
    FILES_DIR: dir,
    SIGNUP: 'open',
    PUBLIC_URL: BASE,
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
    return { status: res.statusCode, body: res.json() as Json };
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
  const gus = await signup('gus');
  const ws = (await call('POST', '/api/workspaces', ada.token, { name: 'Lab' })).body.workspace
    .id as string;
  const invite = await call('POST', `/api/workspaces/${ws}/invites`, ada.token, {
    emails: ['gus@lab.io'],
    role: 'guest',
  });
  const link = (invite.body.invites[0].link as string).split('/invite/')[1];
  expect((await call('POST', `/api/invites/${link}/accept`, gus.token)).status).toBe(200);

  const a = new TestDevice({
    url: `ws://127.0.0.1:${port}/api/sync/${ws}`,
    token: ada.token,
    deviceId: 'ada-1',
  });
  cleanups.push(() => a.client.stop());
  a.client.start();
  await until(() => a.client.state.state === 'live', 'live');
  const T = (await call('GET', `/api/workspaces/${ws}/scopes`, ada.token)).body
    .defaultScopeId as string;
  const tree = a.doc('workspace');
  createPage(tree, { id: READING, title: 'Reading list', kind: 'database' });
  createPage(tree, { id: IDEAS, title: 'Ideas', kind: 'database' });
  createPage(tree, { id: SECRET, title: 'Salaries', kind: 'database' });
  const reading = a.doc(READING);
  initDatabase(reading, { databaseId: READING });
  addProperty(reading, {
    name: 'Kind',
    type: 'select',
    config: {
      options: [
        { id: 'o-article', name: 'Article', color: 'blue' },
        { id: 'o-video', name: 'Video', color: 'red' },
      ],
    },
  });
  addProperty(reading, { name: 'Source', type: 'url' });
  addProperty(reading, { name: 'Read by', type: 'person' });
  initDatabase(a.doc(IDEAS), { databaseId: IDEAS });
  initDatabase(a.doc(SECRET), { databaseId: SECRET });
  await until(() => a.outbox.length === 0, 'sent');
  for (const [id, role] of [
    [READING, 'create'],
    [IDEAS, 'view'],
  ] as const) {
    const shared = await call('POST', `/api/workspaces/${ws}/pages/${id}/share`, ada.token, {
      scope: T,
    });
    expect(shared.status).toBe(201);
    const scope = shared.body.scope.id as string;
    const granted = await call('PUT', `/api/workspaces/${ws}/scopes/${scope}/access`, ada.token, {
      principal: `user:${gus.id}`,
      role,
    });
    expect(granted.status).toBe(200);
  }
  const state = async (docId: string) => {
    const doc = new Y.Doc();
    const update = await store.docState(ws, docId);
    if (update) Y.applyUpdate(doc, update);
    return doc;
  };
  const clip = async (
    method: string,
    url: string,
    token: string,
    payload?: object,
    origin = EXTENSION,
  ) => {
    const res = await app.inject({
      method: method as 'GET',
      url,
      payload,
      headers: { authorization: `Bearer ${token}`, origin },
    });
    return { status: res.statusCode, body: res.json() as Json, headers: res.headers };
  };
  return { app, store, ws, ada, gus, state, clip, call };
}

describe('the web clipper', () => {
  it('saves an article into a database Gus can add to, as Gus', async () => {
    const w = await world();
    const { page, token } = await signIn(w.app, w.gus.token, w.ws, `${BASE}/api/clip`);
    expect(page).toContain('save pages to Workspace');

    // Only the databases he can add rows to (not one he only reads, nor one not shared).
    const list = await w.clip('GET', '/api/clip/databases', token);
    expect(list.status).toBe(200);
    expect(list.headers['access-control-allow-origin']).toBe(EXTENSION);
    expect(list.body.databases.map((d: Json) => d.title)).toEqual(['Reading list']);

    const db = await w.clip('GET', `/api/clip/databases/${READING}`, token);
    expect(db.status).toBe(200);
    const byName = (name: string) => db.body.properties.find((p: Json) => p.name === name);
    expect(byName('Kind').options.map((o: Json) => o.name)).toEqual(['Article', 'Video']);
    expect(byName('Source').type).toBe('url');
    expect(db.body.people.map((p: Json) => p.id)).toContain(w.gus.id);

    const saved = await w.clip('POST', '/api/clip', token, {
      databaseId: READING,
      title: 'How gears mesh',
      url: 'https://example.com/gears',
      html: '<h2>Teeth</h2><p>Gears <b>mesh</b> at the pitch circle.</p><ul><li>Spur</li><li>Helical</li></ul><img src="https://example.com/g.png" alt="A gear">',
      values: { [byName('Kind').id]: 'Article', [byName('Read by').id]: [w.gus.id] },
    });
    expect(saved.status).toBe(201);
    expect(saved.body.url).toBe(`${BASE}/w/${w.ws}#page=${saved.body.id}`);

    const reading = readDatabase(await w.state(READING));
    const row = reading.rows.find((r) => r.id === saved.body.id)!;
    expect(row.title).toBe('How gears mesh');
    expect(row.values[byName('Source').id]).toBe('https://example.com/gears');
    expect(row.values[byName('Kind').id]).toBe('o-article');
    expect(row.values[byName('Read by').id]).toEqual([w.gus.id]);
    expect(row.createdBy).toBe(w.gus.id);
    const content = JSON.stringify(
      (await w.state(saved.body.id)).getXmlFragment(PAGE_CONTENT_FIELD).toJSON(),
    );
    for (const text of ['Teeth', 'mesh', 'pitch circle', 'Helical', 'https://example.com/g.png']) {
      expect(content).toContain(text);
    }

    // Plain text (a selection without markup) becomes paragraphs.
    const text = await w.clip('POST', '/api/clip', token, {
      databaseId: READING,
      title: '',
      url: 'https://example.com/note',
      text: 'First line\nsecond line\n\nNext paragraph',
    });
    expect(text.status).toBe(201);
    const second = readDatabase(await w.state(READING)).rows.find((r) => r.id === text.body.id)!;
    expect(second.title).toBe('https://example.com/note');
    const paragraphs = JSON.stringify(
      (await w.state(text.body.id)).getXmlFragment(PAGE_CONTENT_FIELD).toJSON(),
    );
    expect(paragraphs).toContain('Next paragraph');

    // Field rules apply: once "Kind" is hidden from others, the clipper doesn't offer it.
    const ruled = await w.call(
      'PUT',
      `/api/workspaces/${w.ws}/databases/${READING}/rules`,
      w.ada.token,
      {
        rows: [],
        hidden: [byName('Kind').id],
      },
    );
    expect(ruled.status).toBe(200);
    const after = await w.clip('GET', `/api/clip/databases/${READING}`, token);
    expect(after.body.properties.map((p: Json) => p.name)).not.toContain('Kind');
    expect(after.body.properties.map((p: Json) => p.name)).toContain('Source');
  });

  it('refuses databases Gus can’t add to, unknown options, web pages and other tokens', async () => {
    const w = await world();
    const { token } = await signIn(w.app, w.gus.token, w.ws, `${BASE}/api/clip`);
    const into = (databaseId: string, extra: object = {}) =>
      w.clip('POST', '/api/clip', token, { databaseId, title: 'x', ...extra });
    expect((await into(IDEAS)).status).toBe(404);
    expect((await into(SECRET)).status).toBe(404);
    expect((await w.clip('GET', `/api/clip/databases/${SECRET}`, token)).status).toBe(404);
    const db = await w.clip('GET', `/api/clip/databases/${READING}`, token);
    const kind = db.body.properties.find((p: Json) => p.name === 'Kind').id as string;
    const unknown = await into(READING, { values: { [kind]: 'Podcast' } });
    expect(unknown.status).toBe(400);
    expect(unknown.body.message).toContain('Podcast');
    expect((await into(READING, { url: 'javascript:alert(1)' })).status).toBe(400);
    expect((await into(READING, { html: 'x'.repeat(500_001) })).status).toBe(400);

    // Only extension pages may call it from a browser.
    const fromSite = await w.clip(
      'GET',
      '/api/clip/databases',
      token,
      undefined,
      'https://evil.example',
    );
    expect(fromSite.status).toBe(403);
    expect(fromSite.headers['access-control-allow-origin']).toBeUndefined();
    const preflight = await w.app.inject({
      method: 'OPTIONS',
      url: '/api/clip',
      headers: { origin: 'moz-extension://0a1b2c3d-1111-2222-3333-444455556666' },
    });
    expect(preflight.statusCode).toBe(204);
    expect(preflight.headers['access-control-allow-origin']).toBe(
      'moz-extension://0a1b2c3d-1111-2222-3333-444455556666',
    );

    // The clipper's token works only here; an AI app's token (for /mcp) doesn't, nor a session.
    const mcp = await signIn(w.app, w.gus.token, w.ws, `${BASE}/mcp`);
    expect((await w.clip('GET', '/api/clip/databases', mcp.token)).status).toBe(401);
    expect((await w.clip('GET', '/api/clip/databases', w.gus.token)).status).toBe(401);
    const atMcp = await w.app.inject({
      method: 'POST',
      url: '/mcp',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      payload: { jsonrpc: '2.0', id: 1, method: 'tools/list' },
    });
    expect(atMcp.statusCode).toBe(401);
  });
});
