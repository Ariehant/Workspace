/**
 * Mail in the Inbox: Gmail and Outlook accounts connected in Integrations, several per person,
 * read and answered through the server, against a real server and Postgres and a fake Google
 * and Microsoft (`@workspace/mail/testing`).
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startFakeMail, type FakeMail } from '@workspace/mail/testing';
import { PgStore } from '@workspace/storage-remote';
import { createTestDatabase } from '@workspace/storage-remote/testing';
import { afterAll, afterEach, beforeAll, describe, expect, inject, it } from 'vitest';
import { buildServer } from './app';
import { loadConfig } from './config';
import { FsStorage } from './files';

let dir: string;
const cleanups: (() => Promise<unknown> | void)[] = [];
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'workspace-mail-'));
});
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

const freePort = () =>
  new Promise<number>((resolve) => {
    const s = createServer().listen(0, '127.0.0.1', () => {
      const { port } = s.address() as AddressInfo;
      s.close(() => resolve(port));
    });
  });

const person = (name: string, email: string) => ({ name, email });
const ADA1 = 'ada.lab@gmail.com';
const ADA2 = 'ada.home@gmail.com';
const ADA3 = 'ada@outlook.com';

function mailboxes(fake: FakeMail) {
  fake.addAccount({
    provider: 'gmail',
    email: ADA1,
    name: 'Ada Lab',
    threads: [
      {
        id: 'g1',
        subject: 'Gripper quote',
        inbox: true,
        messages: [
          {
            id: 'g1a',
            from: person('Vik', 'vik@parts.io'),
            to: [person('Ada Lab', ADA1)],
            date: '2026-12-01T09:00:00Z',
            text: 'Quote attached.',
          },
          {
            id: 'g1b',
            from: person('Vik', 'vik@parts.io'),
            to: [person('Ada Lab', ADA1), person('Sam', 'sam@lab.io')],
            cc: [person('Ops', 'ops@parts.io')],
            date: '2026-12-05T09:00:00Z',
            text: 'Any questions?',
            html: '<p>Any <b>questions</b>?</p>',
            unread: true,
          },
        ],
      },
      {
        id: 'g2',
        subject: 'Old newsletter',
        inbox: true,
        messages: [
          {
            id: 'g2a',
            from: person('News', 'news@x.io'),
            to: [person('', ADA1)],
            date: '2026-11-01T09:00:00Z',
            text: 'Hi',
          },
        ],
      },
    ],
  });
  fake.addAccount({
    provider: 'gmail',
    email: ADA2,
    name: 'Ada',
    threads: [
      {
        id: 'h1',
        subject: 'Dinner Friday',
        inbox: true,
        messages: [
          {
            id: 'h1a',
            from: person('Mo', 'mo@home.io'),
            to: [person('', ADA2)],
            date: '2026-12-06T18:00:00Z',
            text: 'Pizza?',
            unread: true,
          },
        ],
      },
    ],
  });
  fake.addAccount({
    provider: 'outlook',
    email: ADA3,
    name: 'Ada L',
    threads: [
      {
        id: "conv'1",
        subject: 'Budget review',
        inbox: true,
        messages: [
          {
            id: 'o1a',
            from: person('Fin', 'fin@corp.com'),
            to: [person('Ada L', ADA3)],
            cc: [person('Kay', 'kay@corp.com')],
            date: '2026-12-04T10:00:00Z',
            text: 'Numbers inside.',
            unread: true,
          },
        ],
      },
    ],
  });
}

async function world() {
  const fake = await startFakeMail();
  cleanups.push(() => fake.close());
  mailboxes(fake);
  const store = new PgStore(await createTestDatabase(inject('pgUrl')), { max: 8 });
  await store.migrate();
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const config = loadConfig({
    DATABASE_URL: 'postgres://unused',
    LOG_LEVEL: 'silent',
    FILES_DIR: dir,
    SIGNUP: 'open',
    PUBLIC_URL: base,
    PLUGIN_ALLOW_PRIVATE: 'true',
    PLUGIN_ALLOW_HTTP: 'true',
    SECRETS_KEY: 'a-secrets-key-of-at-least-32-characters!',
    ...fake.urls,
  });
  const app = buildServer({ config, store, files: new FsStorage(dir), mailer: null });
  await app.listen({ host: '127.0.0.1', port });
  cleanups.push(async () => {
    app.server.closeAllConnections();
    await app.close();
    await store.close();
  });
  const call = async (method: string, url: string, token: string, payload?: object) => {
    const res = await app.inject({
      method: method as 'GET',
      url,
      payload,
      headers: { authorization: `Bearer ${token}`, 'x-workspace-client': 'test' },
    });
    return { status: res.statusCode, body: res.json() as Json };
  };
  const signup = async (name: string) => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/auth/signup',
      payload: {
        email: `${name}@lab.io`,
        name,
        password: 'correct horse battery',
        client: 'desktop',
      },
      headers: { 'x-workspace-client': 'test' },
    });
    const body = res.json() as Json;
    return { id: body.user.id as string, token: body.token as string };
  };
  const ada = await signup('ada');
  const bob = await signup('bob');
  const ws = (await call('POST', '/api/workspaces', ada.token, { name: 'Lab' })).body.workspace
    .id as string;
  const invite = await call('POST', `/api/workspaces/${ws}/invites`, ada.token, {
    emails: ['bob@lab.io'],
    role: 'member',
  });
  const inviteToken = (invite.body.invites[0].link as string).split('/invite/')[1];
  expect((await call('POST', `/api/invites/${inviteToken}/accept`, bob.token)).status).toBe(200);
  const api = (path: string) => `/api/workspaces/${ws}${path}`;

  const turnOn = async (catalogKey: string) => {
    const res = await call('POST', api('/plugins'), ada.token, {
      catalogKey,
      usableBy: 'members',
      oauthClient: { clientId: `${catalogKey}-client`, clientSecret: 'shh' },
    });
    expect(res.status).toBe(201);
    return res.body.id as string;
  };

  /** Sign an account in, in Ada's browser: start link → the provider → the callback. */
  const connect = async (
    pluginId: string,
    provider: 'gmail' | 'outlook',
    email: string,
    who = ada,
  ) => {
    fake.signInAs(provider, email);
    const start = await app.inject({
      url: `/api/mail/oauth/start?workspace=${ws}&plugin=${pluginId}`,
      headers: { cookie: `ws_session=${who.token}` },
    });
    expect(start.statusCode).toBe(302);
    const state = /ws_mail_signin=([^;]+)/.exec(String(start.headers['set-cookie']))![1]!;
    const authorize = new URL(String(start.headers.location));
    expect(authorize.searchParams.get('client_id')).toBe(
      provider === 'gmail' ? 'gmail-client' : 'outlook-client',
    );
    expect(authorize.searchParams.get('redirect_uri')).toBe(`${base}/api/mail/oauth/callback`);
    const consent = await fetch(authorize, { redirect: 'manual' });
    const back = new URL(consent.headers.get('location')!);
    const done = await app.inject({
      url: `${back.pathname}${back.search}`,
      headers: { cookie: `ws_mail_signin=${state}` },
    });
    return { done, back, state };
  };

  return { app, store, fake, base, ws, ada, bob, call, api, turnOn, connect };
}

describe('mail', () => {
  it('connects several accounts per person, shows them unified or one at a time, and answers mail', async () => {
    const w = await world();
    const gmail = await w.turnOn('gmail');
    const outlook = await w.turnOn('outlook');
    // Like any directory app with a URL: once per workspace.
    expect(
      (
        await w.call('POST', w.api('/plugins'), w.ada.token, {
          catalogKey: 'gmail',
          oauthClient: { clientId: 'x' },
        })
      ).status,
    ).toBe(400);

    let accounts = await w.call('GET', w.api('/mail/accounts'), w.ada.token);
    expect(accounts.body.accounts).toEqual([]);
    expect(accounts.body.apps.map((a: Json) => a.provider).sort()).toEqual(['gmail', 'outlook']);

    for (const [plugin, provider, email] of [
      [gmail, 'gmail', ADA1],
      [gmail, 'gmail', ADA2],
      [outlook, 'outlook', ADA3],
    ] as const) {
      const { done } = await w.connect(plugin, provider, email);
      expect(done.statusCode).toBe(200);
      expect(done.body).toContain(`Connected ${email}`);
    }
    // Signing the same account in again keeps one.
    expect((await w.connect(gmail, 'gmail', ADA1)).done.statusCode).toBe(200);

    accounts = await w.call('GET', w.api('/mail/accounts'), w.ada.token);
    const byEmail = Object.fromEntries(accounts.body.accounts.map((a: Json) => [a.email, a]));
    expect(Object.keys(byEmail).sort()).toEqual([ADA2, ADA1, ADA3].sort());
    expect(byEmail[ADA3]).toMatchObject({
      provider: 'outlook',
      appName: 'Outlook',
      status: 'connected',
      name: 'Ada L',
    });

    // Integrations shows each mail app's accounts; its redirect address is the mail one.
    const plugins = await w.call('GET', w.api('/plugins'), w.ada.token);
    expect(plugins.body.mailRedirectUrl).toBe(`${w.base}/api/mail/oauth/callback`);
    const gmailView = plugins.body.plugins.find((p: Json) => p.id === gmail);
    expect(gmailView).toMatchObject({
      mail: 'gmail',
      connected: true,
      status: 'connected',
      tools: [],
    });
    expect(gmailView.accounts.map((a: Json) => a.email).sort()).toEqual([ADA1, ADA2].sort());
    expect(gmailView.signInUrl).toBe(
      `${w.base}/api/mail/oauth/start?workspace=${w.ws}&plugin=${gmail}`,
    );

    // The tokens are sealed at rest.
    const { rows } = await w.store.pool.query<{ secret: string }>(
      'SELECT secret FROM mail_accounts',
    );
    for (const r of rows) {
      expect(r.secret.startsWith('v1:')).toBe(true);
      expect(r.secret).not.toContain('at-');
    }

    // All accounts: newest first, each thread saying whose it is.
    const all = await w.call('GET', w.api('/mail/threads?account=all'), w.ada.token);
    expect(all.status).toBe(200);
    expect(all.body.problems).toEqual([]);
    expect(
      all.body.threads.map((t: Json) => [
        byEmail[ADA1].id === t.account ? ADA1 : byEmail[ADA2].id === t.account ? ADA2 : ADA3,
        t.subject,
      ]),
    ).toEqual([
      [ADA2, 'Dinner Friday'],
      [ADA1, 'Gripper quote'],
      [ADA3, 'Budget review'],
      [ADA1, 'Old newsletter'],
    ]);
    expect(all.body.next).toBeNull();

    // One account.
    const one = await w.call(
      'GET',
      w.api(`/mail/threads?account=${byEmail[ADA1].id}`),
      w.ada.token,
    );
    expect(one.body.threads.map((t: Json) => t.subject)).toEqual([
      'Gripper quote',
      'Old newsletter',
    ]);
    expect(one.body.threads[0]).toMatchObject({
      unread: true,
      count: 2,
      account: byEmail[ADA1].id,
    });
    const searched = await w.call('GET', w.api(`/mail/threads?account=all&q=pizza`), w.ada.token);
    expect(searched.body.threads.map((t: Json) => t.subject)).toEqual(['Dinner Friday']);

    // A conversation, then a reply to everyone on it.
    const thread = await w.call(
      'GET',
      w.api(`/mail/accounts/${byEmail[ADA1].id}/threads/g1`),
      w.ada.token,
    );
    expect(thread.body.thread.messages.map((m: Json) => m.text)).toEqual([
      'Quote attached.',
      'Any questions?',
    ]);
    expect(thread.body.thread.messages[1].html).toBe('<p>Any <b>questions</b>?</p>');
    const replied = await w.call(
      'POST',
      w.api(`/mail/accounts/${byEmail[ADA1].id}/threads/g1/reply`),
      w.ada.token,
      {
        text: 'Ship two, please.',
        all: true,
      },
    );
    expect(replied.status).toBe(200);
    expect(w.fake.accounts.get(ADA1)!.sent).toEqual([
      {
        threadId: 'g1',
        to: ['vik@parts.io', 'sam@lab.io'],
        cc: ['ops@parts.io'],
        subject: 'Re: Gripper quote',
        text: 'Ship two, please.',
      },
    ]);

    // Outlook: a reply, read, archive.
    const conv = encodeURIComponent("conv'1");
    expect(
      (
        await w.call(
          'POST',
          w.api(`/mail/accounts/${byEmail[ADA3].id}/threads/${conv}/reply`),
          w.ada.token,
          { text: 'Looks fine.' },
        )
      ).status,
    ).toBe(200);
    expect(w.fake.accounts.get(ADA3)!.sent[0]).toMatchObject({
      threadId: "conv'1",
      to: ['fin@corp.com'],
      text: 'Looks fine.',
    });
    expect(
      (
        await w.call(
          'POST',
          w.api(`/mail/accounts/${byEmail[ADA3].id}/threads/${conv}/read`),
          w.ada.token,
          { read: true },
        )
      ).status,
    ).toBe(200);
    expect(w.fake.accounts.get(ADA3)!.threads[0]!.messages[0]!.unread).toBe(false);
    expect(
      (
        await w.call(
          'POST',
          w.api(`/mail/accounts/${byEmail[ADA3].id}/threads/${conv}/archive`),
          w.ada.token,
          {},
        )
      ).status,
    ).toBe(200);
    expect(
      (await w.call('GET', w.api(`/mail/threads?account=${byEmail[ADA3].id}`), w.ada.token)).body
        .threads,
    ).toEqual([]);

    // Gmail: unread again, archive.
    await w.call('POST', w.api(`/mail/accounts/${byEmail[ADA2].id}/threads/h1/read`), w.ada.token, {
      read: true,
    });
    expect(w.fake.accounts.get(ADA2)!.threads[0]!.messages[0]!.unread).toBe(false);
    await w.call('POST', w.api(`/mail/accounts/${byEmail[ADA2].id}/threads/h1/read`), w.ada.token, {
      read: false,
    });
    expect(w.fake.accounts.get(ADA2)!.threads[0]!.messages[0]!.unread).toBe(true);
    await w.call(
      'POST',
      w.api(`/mail/accounts/${byEmail[ADA2].id}/threads/h1/archive`),
      w.ada.token,
      {},
    );
    expect(w.fake.accounts.get(ADA2)!.threads[0]!.inbox).toBe(false);

    // A new message, from the account chosen.
    const sent = await w.call(
      'POST',
      w.api(`/mail/accounts/${byEmail[ADA3].id}/send`),
      w.ada.token,
      {
        to: 'Gia <gia@corp.com>, hal@corp.com',
        cc: '',
        subject: 'Kickoff',
        text: 'Monday 10am.',
      },
    );
    expect(sent.status).toBe(200);
    expect(w.fake.accounts.get(ADA3)!.sent.at(-1)).toMatchObject({
      threadId: null,
      to: ['gia@corp.com', 'hal@corp.com'],
      subject: 'Kickoff',
    });
    const badTo = await w.call(
      'POST',
      w.api(`/mail/accounts/${byEmail[ADA1].id}/send`),
      w.ada.token,
      { to: 'nobody', subject: 'x', text: 'y' },
    );
    expect(badTo.status).toBe(400);

    // Ada's accounts are hers: Bob sees none and can't open them.
    expect((await w.call('GET', w.api('/mail/accounts'), w.bob.token)).body.accounts).toEqual([]);
    expect(
      (await w.call('GET', w.api(`/mail/accounts/${byEmail[ADA1].id}/threads/g1`), w.bob.token))
        .status,
    ).toBe(404);
    expect(
      (await w.call('GET', w.api(`/mail/threads?account=${byEmail[ADA1].id}`), w.bob.token)).status,
    ).toBe(404);

    // Disconnecting one account leaves the others; disconnecting the app removes its accounts.
    expect(
      (await w.call('DELETE', w.api(`/mail/accounts/${byEmail[ADA2].id}`), w.ada.token)).status,
    ).toBe(200);
    expect(
      (await w.call('GET', w.api('/mail/accounts'), w.ada.token)).body.accounts
        .map((a: Json) => a.email)
        .sort(),
    ).toEqual([ADA1, ADA3].sort());
    expect(
      (await w.call('DELETE', w.api(`/plugins/${gmail}/connection`), w.ada.token)).status,
    ).toBe(200);
    expect(
      (await w.call('GET', w.api('/mail/accounts'), w.ada.token)).body.accounts.map(
        (a: Json) => a.email,
      ),
    ).toEqual([ADA3]);
    // Turning the app off removes them too.
    expect((await w.call('DELETE', w.api(`/plugins/${outlook}`), w.ada.token)).status).toBe(200);
    expect((await w.call('GET', w.api('/mail/accounts'), w.ada.token)).body).toEqual({
      accounts: [],
      apps: [{ pluginId: gmail, provider: 'gmail', name: 'Gmail', signInUrl: expect.any(String) }],
    });
  });

  it('refreshes tokens, and asks for a new sign-in when the account refuses; the others still show', async () => {
    const w = await world();
    const gmail = await w.turnOn('gmail');
    const outlook = await w.turnOn('outlook');
    w.fake.expiresIn = 10; // under a minute: every use refreshes
    await w.connect(gmail, 'gmail', ADA1);
    await w.connect(outlook, 'outlook', ADA3);
    const before = w.fake.refreshes;
    expect(
      (await w.call('GET', w.api('/mail/threads?account=all'), w.ada.token)).body.threads,
    ).toHaveLength(3);
    expect(w.fake.refreshes).toBeGreaterThanOrEqual(before + 2);

    w.fake.revoked = true;
    const all = await w.call('GET', w.api('/mail/threads?account=all'), w.ada.token);
    expect(all.status).toBe(200);
    expect(all.body.threads).toEqual([]);
    expect(all.body.problems.map((p: Json) => [p.email, p.code]).sort()).toEqual([
      [ADA1, 'needs_auth'],
      [ADA3, 'needs_auth'],
    ]);
    const accounts = (await w.call('GET', w.api('/mail/accounts'), w.ada.token)).body.accounts;
    expect(accounts.every((a: Json) => a.status === 'needs_auth')).toBe(true);
    const plugins = await w.call('GET', w.api('/plugins'), w.ada.token);
    expect(plugins.body.plugins.find((p: Json) => p.id === gmail).status).toBe('needs_auth');

    // Signing in again fixes it; an account the provider takes back works again by itself.
    w.fake.revoked = false;
    w.fake.expiresIn = 3600;
    await w.connect(gmail, 'gmail', ADA1);
    const fixed = await w.call('GET', w.api('/mail/threads?account=all'), w.ada.token);
    expect(fixed.body.problems).toEqual([]);
    expect(fixed.body.threads.map((t: Json) => t.subject)).toEqual([
      'Gripper quote',
      'Budget review',
      'Old newsletter',
    ]);
    const again = (await w.call('GET', w.api('/mail/accounts'), w.ada.token)).body.accounts;
    expect(again.every((a: Json) => a.status === 'connected')).toBe(true);
  });

  it('finishes a sign-in only in the browser that started it, once', async () => {
    const w = await world();
    const gmail = await w.turnOn('gmail');
    // Not signed in to Workspace in this browser.
    const anonymous = await w.app.inject({
      url: `/api/mail/oauth/start?workspace=${w.ws}&plugin=${gmail}`,
    });
    expect(anonymous.statusCode).toBe(401);
    // A sign-in link sent to someone else: their browser has no state cookie.
    w.fake.signInAs('gmail', ADA1);
    const start = await w.app.inject({
      url: `/api/mail/oauth/start?workspace=${w.ws}&plugin=${gmail}`,
      headers: { cookie: `ws_session=${w.ada.token}` },
    });
    const consent = await fetch(String(start.headers.location), { redirect: 'manual' });
    const back = new URL(consent.headers.get('location')!);
    const elsewhere = await w.app.inject({ url: `${back.pathname}${back.search}` });
    expect(elsewhere.statusCode).toBe(400);
    expect(elsewhere.body).toContain('wasn’t started in this browser');
    const state = /ws_mail_signin=([^;]+)/.exec(String(start.headers['set-cookie']))![1]!;
    const ok = await w.app.inject({
      url: `${back.pathname}${back.search}`,
      headers: { cookie: `ws_mail_signin=${state}` },
    });
    expect(ok.statusCode).toBe(200);
    const again = await w.app.inject({
      url: `${back.pathname}${back.search}`,
      headers: { cookie: `ws_mail_signin=${state}` },
    });
    expect(again.statusCode).toBe(400);
    expect((await w.call('GET', w.api('/mail/accounts'), w.ada.token)).body.accounts).toHaveLength(
      1,
    );

    // Only members who may use the app: Bob, once it's for admins only, can't start one.
    await w.call('PATCH', w.api(`/plugins/${gmail}`), w.ada.token, { usableBy: 'admins' });
    const refused = await w.app.inject({
      url: `/api/mail/oauth/start?workspace=${w.ws}&plugin=${gmail}`,
      headers: { cookie: `ws_session=${w.bob.token}` },
    });
    expect(refused.statusCode).toBe(400);
    expect(refused.body).toContain('Only owners and admins');
  });
});
