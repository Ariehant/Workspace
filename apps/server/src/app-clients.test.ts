/**
 * What the phone apps need from the server (auth/app-clients.ts): a token sign-in, CORS for
 * their pages' origins (never with credentials, never a cookie), one-time sync tickets for
 * the WebSocket, and media tokens for images and files.
 */
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { PgStore } from '@workspace/storage-remote';
import { createTestDatabase } from '@workspace/storage-remote/testing';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import { WebSocket } from 'ws';
import { buildServer } from './app';
import { SyncTickets, SYNC_TICKET_TTL_MS } from './auth/app-clients';
import { MEDIA_TOKEN_TTL_MS } from './auth/context';
import { loadConfig } from './config';
import { FsStorage } from './files';

let dir: string;
const cleanups: (() => Promise<unknown>)[] = [];
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'workspace-app-clients-'));
});
afterAll(async () => {
  for (const c of cleanups.reverse()) await c();
  rmSync(dir, { recursive: true, force: true });
});

const BASE = 'http://app.test';
const IOS = 'capacitor://localhost';
const ANDROID = 'https://localhost';
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAQAAAADCAIAAAA7ljmRAAAAEklEQVR4nGP4z8AARwzEcQwDAH2gC/UmQhvLAAAAAElFTkSuQmCC',
  'base64',
);
const fileId = `${createHash('sha256').update(PNG).digest('hex')}.png`;

async function setup() {
  const store = new PgStore(await createTestDatabase(inject('pgUrl')), { max: 4 });
  await store.migrate();
  const config = loadConfig({
    DATABASE_URL: 'postgres://unused',
    LOG_LEVEL: 'silent',
    FILES_DIR: join(dir, 'files'),
    SIGNUP: 'open',
    PUBLIC_URL: BASE,
  });
  const app = buildServer({
    config,
    store,
    files: new FsStorage(join(dir, 'files')),
    mailer: null,
  });
  await app.listen({ host: '127.0.0.1', port: 0 });
  const port = (app.server.address() as AddressInfo).port;
  cleanups.push(
    () => app.close(),
    () => store.close(),
  );
  // The phone app signs up and in with `client: 'mobile'` and gets a token back.
  const signup = await app.inject({
    method: 'POST',
    url: '/api/auth/signup',
    headers: { origin: IOS, 'content-type': 'application/json', 'x-workspace-client': 'mobile' },
    payload: {
      email: 'ada@lab.io',
      name: 'Ada',
      password: 'long password',
      client: 'mobile',
      deviceName: 'Ada’s iPhone',
    },
  });
  expect(signup.statusCode).toBe(201);
  expect(signup.headers['set-cookie']).toBeUndefined();
  const token = signup.json().token as string;
  expect(token).toBeTruthy();
  const ws = await store.createWorkspace('Lab', signup.json().user.id);
  return { app, store, port, token, ws };
}

describe('the phone apps', () => {
  it('sign in with a token, as a "mobile" session', async () => {
    const s = await setup();
    const login = await s.app.inject({
      method: 'POST',
      url: '/api/auth/login',
      headers: { origin: ANDROID, 'x-workspace-client': 'mobile' },
      payload: { email: 'ada@lab.io', password: 'long password', client: 'mobile' },
    });
    expect(login.statusCode).toBe(200);
    expect(login.json().token).toBeTruthy();
    const me = await s.app.inject({
      url: '/api/auth/me',
      headers: { authorization: `Bearer ${login.json().token}` },
    });
    expect(me.json().session.kind).toBe('mobile');
    const sessions = await s.app.inject({
      url: '/api/auth/sessions',
      headers: { authorization: `Bearer ${s.token}` },
    });
    expect(sessions.json().sessions.map((x: { kind: string }) => x.kind)).toEqual([
      'mobile',
      'mobile',
    ]);
    // Single sign-on doesn't come back to a phone app yet.
    const oidc = await s.app.inject({ url: '/api/auth/oidc/google/start?client=mobile' });
    expect(oidc.statusCode).toBe(400);
  });

  it('get CORS from their pages’ origins only, without credentials', async () => {
    const s = await setup();
    for (const origin of [IOS, ANDROID]) {
      const preflight = await s.app.inject({
        method: 'OPTIONS',
        url: `/api/workspaces/${s.ws.id}/members`,
        headers: {
          origin,
          'access-control-request-method': 'POST',
          'access-control-request-headers': 'authorization, content-type',
        },
      });
      expect(preflight.statusCode).toBe(204);
      expect(preflight.headers['access-control-allow-origin']).toBe(origin);
      expect(preflight.headers['access-control-allow-headers']).toContain('authorization');
      expect(preflight.headers['access-control-allow-credentials']).toBeUndefined();

      const get = await s.app.inject({
        url: '/api/workspaces',
        headers: { origin, authorization: `Bearer ${s.token}` },
      });
      expect(get.statusCode).toBe(200);
      expect(get.headers['access-control-allow-origin']).toBe(origin);
      expect(get.headers.vary).toContain('origin');
    }
    // Any other page gets nothing.
    for (const origin of ['https://evil.example', 'http://localhost', 'capacitor://evil']) {
      const res = await s.app.inject({
        method: 'OPTIONS',
        url: '/api/workspaces',
        headers: { origin, 'access-control-request-method': 'GET' },
      });
      expect(res.headers['access-control-allow-origin']).toBeUndefined();
    }
  });

  it('never sign in with a cookie from an app’s page', async () => {
    const s = await setup();
    const web = await s.app.inject({
      method: 'POST',
      url: '/api/auth/login',
      headers: { 'x-workspace-client': 'web' },
      payload: { email: 'ada@lab.io', password: 'long password' },
    });
    const cookie = String(web.headers['set-cookie']).split(';')[0]!;
    expect(cookie).toMatch(/^ws_session=/);
    // The cookie works from the server's own page...
    expect((await s.app.inject({ url: '/api/auth/me', headers: { cookie } })).statusCode).toBe(200);
    // ...not from an app's.
    const fromApp = await s.app.inject({ url: '/api/auth/me', headers: { cookie, origin: IOS } });
    expect(fromApp.statusCode).toBe(401);
  });

  it('open the sync socket with a one-time ticket', async () => {
    const s = await setup();
    const issued = await s.app.inject({
      method: 'POST',
      url: '/api/sync/ticket',
      headers: { origin: IOS, authorization: `Bearer ${s.token}` },
    });
    expect(issued.statusCode).toBe(200);
    expect(issued.json().expiresInMs).toBe(SYNC_TICKET_TTL_MS);
    const ticket = issued.json().ticket as string;

    // Signed in, the socket stays open; refused, the server closes it once it has checked.
    const open = (t: string) =>
      new Promise<number | 'open'>((resolve) => {
        const socket = new WebSocket(`ws://127.0.0.1:${s.port}/api/sync/${s.ws.id}?ticket=${t}`, {
          headers: { origin: IOS },
        });
        let timer: NodeJS.Timeout | undefined;
        socket.once('open', () => {
          timer = setTimeout(() => {
            socket.removeAllListeners('close');
            socket.close();
            resolve('open');
          }, 500);
        });
        socket.once('unexpected-response', (_req, res) => resolve(res.statusCode ?? 0));
        socket.once('close', (code) => {
          clearTimeout(timer);
          resolve(code);
        });
      });
    expect(await open(ticket)).toBe('open');
    // Once only, and a made-up one doesn't work.
    expect(await open(ticket)).not.toBe('open');
    expect(await open('made-up')).not.toBe('open');

    // Only for a token's app: a browser signed in with its cookie doesn't need one.
    const web = await s.app.inject({
      method: 'POST',
      url: '/api/auth/login',
      headers: { 'x-workspace-client': 'web' },
      payload: { email: 'ada@lab.io', password: 'long password' },
    });
    const cookie = String(web.headers['set-cookie']).split(';')[0]!;
    const refused = await s.app.inject({
      method: 'POST',
      url: '/api/sync/ticket',
      headers: { cookie, 'x-workspace-client': 'web' },
    });
    expect(refused.statusCode).toBe(400);
  });

  it('tickets expire', () => {
    const tickets = new SyncTickets();
    const t = tickets.issue('token', 1_000);
    expect(tickets.take(t, 1_000 + SYNC_TICKET_TTL_MS + 1)).toBeNull();
    const u = tickets.issue('token', 1_000);
    expect(tickets.take(u, 1_000 + SYNC_TICKET_TTL_MS)).toBe('token');
    expect(tickets.take(u, 1_000)).toBeNull();
  });

  it('show files with a media token, which reads files only and ends with the session', async () => {
    const s = await setup();
    const auth = { authorization: `Bearer ${s.token}` };
    const url = `/api/workspaces/${s.ws.id}/files/${fileId}`;
    const put = await s.app.inject({
      method: 'PUT',
      url,
      payload: PNG,
      headers: {
        ...auth,
        'content-type': 'application/octet-stream',
        'x-file-name': 'gear.png',
        'x-file-mime': 'image/png',
      },
    });
    expect(put.statusCode).toBe(201);

    const issued = await s.app.inject({
      method: 'POST',
      url: '/api/auth/media-token',
      headers: auth,
    });
    expect(issued.statusCode).toBe(200);
    const media = issued.json().token as string;
    const expiresAt = Date.parse(issued.json().expiresAt);
    expect(expiresAt - Date.now()).toBeLessThanOrEqual(MEDIA_TOKEN_TTL_MS);

    const shown = await s.app.inject({ url: `${url}?media=${encodeURIComponent(media)}` });
    expect(shown.statusCode).toBe(200);
    expect(shown.rawPayload.equals(PNG)).toBe(true);

    // Not a sign-in for anything else.
    for (const other of [`/api/workspaces?media=${media}`, `/api/auth/me?media=${media}`]) {
      expect((await s.app.inject({ url: other })).statusCode).toBe(401);
    }
    expect(
      (await s.app.inject({ method: 'DELETE', url: `${url}?media=${media}` })).statusCode,
    ).not.toBe(200);

    // Tampered with: refused.
    const [id, exp, sig] = media.split('.');
    const later = `${id}.${Number(exp) + 1000}.${sig}`;
    expect((await s.app.inject({ url: `${url}?media=${later}` })).statusCode).toBe(401);
    const forged = `${id}.${exp}.${'A'.repeat(sig!.length)}`;
    expect((await s.app.inject({ url: `${url}?media=${forged}` })).statusCode).toBe(401);

    // Signed out: the media token stops working too.
    const sessions = await s.app.inject({ url: '/api/auth/sessions', headers: auth });
    const current = sessions.json().sessions.find((x: { current: boolean }) => x.current);
    const login = await s.app.inject({
      method: 'POST',
      url: '/api/auth/login',
      headers: { 'x-workspace-client': 'mobile' },
      payload: { email: 'ada@lab.io', password: 'long password', client: 'mobile' },
    });
    const revoked = await s.app.inject({
      method: 'DELETE',
      url: `/api/auth/sessions/${current.id}`,
      headers: { authorization: `Bearer ${login.json().token}` },
    });
    expect(revoked.statusCode).toBeLessThan(300);
    expect((await s.app.inject({ url: `${url}?media=${media}` })).statusCode).toBe(401);

    // A media token is for apps signed in with a token.
    const web = await s.app.inject({
      method: 'POST',
      url: '/api/auth/login',
      headers: { 'x-workspace-client': 'web' },
      payload: { email: 'ada@lab.io', password: 'long password' },
    });
    const cookie = String(web.headers['set-cookie']).split(';')[0]!;
    const refused = await s.app.inject({
      method: 'POST',
      url: '/api/auth/media-token',
      headers: { cookie, 'x-workspace-client': 'web' },
    });
    expect(refused.statusCode).toBe(400);
  });
});
