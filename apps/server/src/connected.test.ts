/**
 * Connected apps, one way for every app: browser sign-in with the built-in clients (through
 * the desktop app's loopback listener), who signed in (verified, and nobody else's), grouped
 * search across apps (an MCP app and a mail account), previews and AI context, the activity
 * log, Disconnect & revoke, and credentials always sealed. A fake GitHub MCP server and the
 * fake Google/GitHub from `@workspace/mail/testing` stand in for the real ones.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer as createHttpServer, type IncomingMessage, type Server } from 'node:http';
import { createServer, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Server as McpServer } from '@modelcontextprotocol/sdk/server/index.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { startFakeMail, type FakeMail } from '@workspace/mail/testing';
import { PgStore } from '@workspace/storage-remote';
import { createTestDatabase } from '@workspace/storage-remote/testing';
import { afterAll, afterEach, beforeAll, describe, expect, inject, it } from 'vitest';
import { buildServer } from './app';
import { loadConfig } from './config';
import { FsStorage } from './files';
import { resealPlainSecrets, unseal } from './plugins/secrets';

type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

let dir: string;
const cleanups: (() => Promise<unknown> | void)[] = [];
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'workspace-connected-'));
});
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const OPEN = { PLUGIN_ALLOW_PRIVATE: 'true', PLUGIN_ALLOW_HTTP: 'true' };
const DESKTOP_PORT = 45_678;

const freePort = () =>
  new Promise<number>((resolve) => {
    const s = createServer().listen(0, '127.0.0.1', () => {
      const { port } = s.address() as AddressInfo;
      s.close(() => resolve(port));
    });
  });

/** GitHub's MCP server, as far as search, reading an issue and "who am I" go. */
async function fakeGithubMcp() {
  const calls: { tool: string; args: Json; auth: string }[] = [];
  const http: Server = createHttpServer(async (req: IncomingMessage, res) => {
    const auth = req.headers.authorization ?? '';
    if (!/^Bearer at-/.test(auth)) {
      res.writeHead(401, { 'content-type': 'application/json' }).end('{"error":"unauthorized"}');
      return;
    }
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : undefined;
    const server = new McpServer(
      { name: 'github', version: '1.0.0' },
      { capabilities: { tools: {} } },
    );
    const reads = { readOnlyHint: true };
    server.setRequestHandler(ListToolsRequestSchema, async () => ({
      tools: [
        {
          name: 'search_issues',
          description: 'Search issues',
          inputSchema: {
            type: 'object',
            properties: { query: { type: 'string' }, page_size: { type: 'number' } },
          },
          annotations: reads,
        },
        {
          name: 'search_repositories',
          description: 'Search repositories',
          inputSchema: { type: 'object', properties: { query: { type: 'string' } } },
          annotations: reads,
        },
        {
          name: 'get_issue',
          description: 'Read an issue',
          inputSchema: {
            type: 'object',
            properties: {
              owner: { type: 'string' },
              repo: { type: 'string' },
              issue_number: { type: 'number' },
            },
          },
          annotations: reads,
        },
        {
          name: 'get_me',
          description: 'Who am I',
          inputSchema: { type: 'object' },
          annotations: reads,
        },
      ],
    }));
    server.setRequestHandler(CallToolRequestSchema, async (request) => {
      const args = (request.params.arguments ?? {}) as Json;
      calls.push({ tool: request.params.name, args, auth });
      const out = (value: unknown) => ({
        content: [{ type: 'text', text: JSON.stringify(value) }],
        structuredContent: value as Record<string, unknown>,
      });
      switch (request.params.name) {
        case 'search_issues':
          return out({
            items: [
              {
                number: 12,
                title: 'Gripper slips on wet parts',
                html_url: 'https://github.com/lab/arm/issues/12',
                state: 'open',
                repository_url: 'https://api.github.com/repos/lab/arm',
                node_id: 'I_kwDOraw',
              },
            ],
          });
        case 'search_repositories':
          return out({
            items: [
              {
                full_name: 'lab/arm',
                name: 'arm',
                html_url: 'https://github.com/lab/arm',
                description: 'Robot arm firmware',
              },
            ],
          });
        case 'get_issue':
          return out({
            title: 'Gripper slips on wet parts',
            body: 'The gripper loses hold when parts are wet. Try a rubber pad.',
            html_url: 'https://github.com/lab/arm/issues/12',
          });
        case 'get_me':
          return out({ login: 'ada', id: 4242 });
        default:
          return { isError: true, content: [{ type: 'text', text: 'No such tool' }] };
      }
    });
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    await server.connect(transport);
    await transport.handleRequest(req, res, body);
    res.on('close', () => void server.close());
  });
  await new Promise<void>((r) => http.listen(0, '127.0.0.1', r));
  cleanups.push(
    () =>
      new Promise<void>((r) => {
        http.closeAllConnections();
        http.close(() => r());
      }),
  );
  return { url: `http://127.0.0.1:${(http.address() as AddressInfo).port}/mcp`, calls };
}

async function world(env: Record<string, string> = {}) {
  const fake = await startFakeMail();
  cleanups.push(() => fake.close());
  const store = new PgStore(await createTestDatabase(inject('pgUrl')), { max: 8 });
  await store.migrate();
  const port = await freePort();
  const config = loadConfig({
    DATABASE_URL: 'postgres://unused',
    LOG_LEVEL: 'silent',
    FILES_DIR: dir,
    SIGNUP: 'open',
    PUBLIC_URL: `http://127.0.0.1:${port}`,
    BUILTIN_OAUTH_GITHUB_CLIENT_ID: 'gh-desktop',
    BUILTIN_OAUTH_GITHUB_CLIENT_SECRET: 'gh-shh',
    BUILTIN_OAUTH_GOOGLE_CLIENT_ID: 'google-desktop',
    BUILTIN_OAUTH_GOOGLE_CLIENT_SECRET: 'google-shh',
    ...OPEN,
    ...fake.urls,
    ...env,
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
  const code = (invite.body.invites[0].link as string).split('/invite/')[1];
  expect((await call('POST', `/api/invites/${code}/accept`, bob.token)).status).toBe(200);
  const api = (path: string) => `/api/workspaces/${ws}${path}`;
  return { app, store, config, fake, ws, ada, bob, call, api };
}

type World = Awaited<ReturnType<typeof world>>;

/**
 * The browser part of a desktop sign-in: the provider's consent sends the browser to the
 * desktop app's loopback listener; what the listener would get back.
 */
async function consentAt(authorizationUrl: string) {
  const res = await fetch(authorizationUrl, { redirect: 'manual' });
  expect(res.status).toBe(302);
  const back = new URL(res.headers.get('location')!);
  expect(`${back.origin}${back.pathname}`).toBe(`http://127.0.0.1:${DESKTOP_PORT}/callback`);
  return { code: back.searchParams.get('code')!, state: back.searchParams.get('state')! };
}

/** Sign a person in to a plugin through the desktop app; the loopback-finish answer. */
async function desktopSignIn(w: World, pluginId: string, who: { token: string }) {
  const started = await w.call('POST', w.api(`/plugins/${pluginId}/connect`), who.token, {
    desktopPort: DESKTOP_PORT,
  });
  expect(started.status).toBe(200);
  const back = await consentAt(started.body.authorizationUrl);
  return w.call('POST', w.api('/plugins/oauth/loopback-finish'), who.token, back);
}

async function addGithub(w: World) {
  const mcp = await fakeGithubMcp();
  const added = await w.call('POST', w.api('/plugins'), w.ada.token, {
    catalogKey: 'github',
    url: mcp.url,
  });
  expect(added.status).toBe(201);
  return { id: added.body.id as string, mcp };
}

async function addGmail(w: World, fake: FakeMail) {
  fake.addAccount({
    provider: 'gmail',
    email: 'ada@gmail.example',
    name: 'Ada',
    threads: [
      {
        id: 't-robot',
        subject: 'Robot arm quote',
        inbox: true,
        messages: [
          {
            id: 'm1',
            from: { name: 'Grace', email: 'grace@vendor.example' },
            to: [{ name: 'Ada', email: 'ada@gmail.example' }],
            date: '2026-12-01T10:00:00Z',
            text: 'Here is the quote for the robot arm: 4 axes, 2 kg payload.',
          },
        ],
      },
    ],
  });
  // No client brought by an admin: the built-in one is enough.
  const added = await w.call('POST', w.api('/plugins'), w.ada.token, { catalogKey: 'gmail' });
  expect(added.status).toBe(201);
  return added.body.id as string;
}

describe('connected apps', () => {
  it('signs in to GitHub with the browser (no token), keeps who it is, and hides tool schemas', async () => {
    const w = await world();
    const { id, mcp } = await addGithub(w);

    // The default view says it signs in with GitHub's built-in client; no schemas in it.
    const listed = (await w.call('GET', w.api('/plugins'), w.ada.token)).body.plugins.find(
      (p: Json) => p.id === id,
    );
    expect(listed).toMatchObject({
      builtin: 'github',
      builtinName: 'GitHub',
      needsLoopback: false,
    });

    // A state nobody started is refused (and nothing is connected).
    const started = await w.call('POST', w.api(`/plugins/${id}/connect`), w.ada.token, {
      desktopPort: DESKTOP_PORT,
    });
    const url = new URL(started.body.authorizationUrl);
    expect(url.searchParams.get('client_id')).toBe('gh-desktop');
    expect(url.searchParams.get('redirect_uri')).toBe(`http://127.0.0.1:${DESKTOP_PORT}/callback`);
    expect(url.searchParams.get('code_challenge_method')).toBe('S256');
    const back = await consentAt(started.body.authorizationUrl);
    const forged = await w.call('POST', w.api('/plugins/oauth/loopback-finish'), w.ada.token, {
      state: 'x'.repeat(43),
      code: back.code,
    });
    expect(forged.status).toBe(404);

    // The right state, by the person who started it: connected as their GitHub account.
    const done = await w.call('POST', w.api('/plugins/oauth/loopback-finish'), w.ada.token, back);
    expect(done.status).toBe(200);
    expect(done.body).toMatchObject({ app: 'GitHub', account: 'ada@github.example' });
    // Used once: handing it over again does nothing.
    const replay = await w.call('POST', w.api('/plugins/oauth/loopback-finish'), w.ada.token, back);
    expect(replay.status).toBe(404);

    const mine = (await w.call('GET', w.api('/plugins'), w.ada.token)).body.plugins.find(
      (p: Json) => p.id === id,
    );
    expect(mine).toMatchObject({
      connected: true,
      canSearch: true,
      account: { email: 'ada@github.example', emailVerified: true },
    });
    for (const tool of mine.tools) expect(tool).not.toHaveProperty('inputSchema');
    expect(JSON.stringify(mine)).not.toContain('page_size');
    // The developer tools still get the schemas.
    const tools = await w.call('GET', w.api(`/plugins/${id}/tools`), w.ada.token);
    expect(tools.body.tools.find((t: Json) => t.name === 'search_issues').inputSchema).toBeTruthy();

    // Its token went to GitHub's MCP server as a Bearer header (its tools were listed, then
    // searched); it's sealed at rest.
    expect(mine.tools.length).toBeGreaterThan(0);
    await w.call('GET', w.api('/connected/search?q=gripper'), w.ada.token);
    expect(mcp.calls.find((c) => c.tool === 'search_issues')?.auth).toMatch(/^Bearer at-/);
    const kept = await w.store.plugins.connection(id, w.ada.id);
    expect(kept!.secret!.startsWith('v1:')).toBe(true);
    expect(kept!.connection.identity).toMatchObject({ providerAccountId: '4242' });
  });

  it('refuses a sign-in handed over by someone other than who started it', async () => {
    const w = await world();
    const { id } = await addGithub(w);
    const started = await w.call('POST', w.api(`/plugins/${id}/connect`), w.ada.token, {
      desktopPort: DESKTOP_PORT,
    });
    const back = await consentAt(started.body.authorizationUrl);
    const bobs = await w.call('POST', w.api('/plugins/oauth/loopback-finish'), w.bob.token, back);
    expect(bobs.status).toBe(404);
    expect((await w.store.plugins.connection(id, w.bob.id))?.connection.status ?? 'new').not.toBe(
      'connected',
    );
  });

  it('refuses the same GitHub account for a second person, and an unverified email', async () => {
    const w = await world();
    const { id } = await addGithub(w);
    expect((await desktopSignIn(w, id, w.ada)).status).toBe(200);
    const bobs = await desktopSignIn(w, id, w.bob);
    expect(bobs.status).toBe(403);
    expect(bobs.body.error).toBe('refused');

    // Gmail: Google says the address isn't verified.
    const gmail = await addGmail(w, w.fake);
    w.fake.unverified.add('ada@gmail.example');
    const unverified = await desktopSignIn(w, gmail, w.ada);
    expect(unverified.status).toBe(403);
    expect(unverified.body.message).toMatch(/verif/i);
    expect(await w.store.mailAccounts.list(w.ws, w.ada.id)).toHaveLength(0);

    const log = (await w.call('GET', w.api('/connected/activity'), w.ada.token)).body.events;
    expect(log.map((e: Json) => e.action)).toContain('refused');
  });

  it('a server elsewhere needs the desktop app (or your own OAuth app) for built-in sign-in', async () => {
    const w = await world({ PUBLIC_URL: 'https://ws.example.com' });
    const { id } = await addGithub(w);
    const listed = (await w.call('GET', w.api('/plugins'), w.ada.token)).body.plugins.find(
      (p: Json) => p.id === id,
    );
    expect(listed.needsLoopback).toBe(true);
    const web = await w.call('POST', w.api(`/plugins/${id}/connect`), w.ada.token, {
      browser: true,
    });
    expect(web.status).toBe(409);
    expect(web.body.error).toBe('needs_loopback');
    // From the desktop app it works.
    expect((await desktopSignIn(w, id, w.ada)).status).toBe(200);
  });

  it('searches every connected app at once, grouped, with clean items; previews and reads them for AI', async () => {
    const w = await world();
    const { id } = await addGithub(w);
    expect((await desktopSignIn(w, id, w.ada)).status).toBe(200);
    const gmail = await addGmail(w, w.fake);
    expect((await desktopSignIn(w, gmail, w.ada)).status).toBe(200);

    const found = await w.call('GET', w.api('/connected/search?q=robot'), w.ada.token);
    expect(found.status).toBe(200);
    expect(found.body.failed).toEqual([]);
    const byApp = Object.fromEntries(found.body.groups.map((g: Json) => [g.app, g]));
    expect(Object.keys(byApp).sort()).toEqual(['GitHub', 'Gmail']);
    const issue = byApp.GitHub.items.find((i: Json) => i.type === 'issue');
    expect(issue).toMatchObject({
      title: 'Gripper slips on wet parts',
      url: 'https://github.com/lab/arm/issues/12',
    });
    expect(issue.subtitle).toContain('#12');
    expect(issue.subtitle).toContain('lab/arm');
    expect(byApp.GitHub.items.some((i: Json) => i.type === 'repository')).toBe(true);
    const mail = byApp.Gmail.items[0];
    expect(mail).toMatchObject({ type: 'email', title: 'Robot arm quote' });
    expect(mail.subtitle).toBe('Email · from Grace · 2026-12-01');
    // Only the clean shape: nothing raw from the apps.
    for (const g of found.body.groups) {
      for (const item of g.items) {
        expect(Object.keys(item).sort()).toEqual(['id', 'subtitle', 'title', 'type', 'url']);
      }
    }
    expect(JSON.stringify(found.body)).not.toContain('I_kwDOraw');

    // One kind of app (the pills): mail only.
    const onlyMail = await w.call('GET', w.api('/connected/search?q=robot&app=mail'), w.ada.token);
    expect(onlyMail.body.groups.map((g: Json) => g.app)).toEqual(['Gmail']);

    // A hover card, and a pasted link made into an item.
    const card = await w.call('POST', w.api('/connected/preview'), w.ada.token, { id: issue.id });
    expect(card.body.preview).toMatchObject({ app: 'GitHub', item: { title: issue.title } });
    expect(card.body.preview.snippet).toContain('rubber pad');
    const pasted = await w.call('POST', w.api('/connected/preview'), w.ada.token, {
      url: 'https://github.com/lab/arm/issues/12',
    });
    expect(pasted.body.preview.item).toMatchObject({ title: 'Gripper slips on wet parts' });

    // Their contents for an AI app, each read as the person.
    const context = await w.call('POST', w.api('/connected/context'), w.ada.token, {
      items: [issue.id, mail.id],
    });
    expect(context.status).toBe(200);
    expect(context.body.entries[0].text).toContain('rubber pad');
    expect(context.body.entries[1].text).toContain('2 kg payload');

    // Bob has nothing connected: nothing found, and Ada's items aren't his to read.
    const bobs = await w.call('GET', w.api('/connected/search?q=robot'), w.bob.token);
    expect(bobs.body.groups).toEqual([]);
    const bobReads = await w.call('POST', w.api('/connected/context'), w.bob.token, {
      items: [mail.id],
    });
    expect(bobReads.body.entries[0].text).toBeNull();

    // Quick find's list is the same search, flattened.
    const quick = await w.call('GET', w.api('/plugins/search?q=robot'), w.ada.token);
    expect(quick.body.results.some((r: Json) => r.app === 'Gmail' && r.kind === 'email')).toBe(
      true,
    );

    // Everything read is in Ada's log; members see only their own, admins everyone's.
    const log = (await w.call('GET', w.api('/connected/activity'), w.ada.token)).body.events;
    const actions = log.map((e: Json) => e.action);
    for (const a of ['connected', 'search', 'preview', 'context']) expect(actions).toContain(a);
    const bobLog = await w.call('GET', w.api('/connected/activity?everyone=true'), w.bob.token);
    expect(bobLog.body.canSeeEveryone).toBe(false);
    expect(bobLog.body.events.every((e: Json) => !('user' in e))).toBe(true);
    expect(bobLog.body.events.some((e: Json) => e.action === 'context')).toBe(false);
    const all = await w.call('GET', w.api('/connected/activity?everyone=true'), w.ada.token);
    expect(all.body.events.some((e: Json) => e.user === 'ada')).toBe(true);
  });

  it('Disconnect & revoke tells Google and GitHub to forget the sign-in', async () => {
    const w = await world();
    const { id } = await addGithub(w);
    expect((await desktopSignIn(w, id, w.ada)).status).toBe(200);
    const gmail = await addGmail(w, w.fake);
    expect((await desktopSignIn(w, gmail, w.ada)).status).toBe(200);

    const gh = await w.call('DELETE', w.api(`/plugins/${id}/connection`), w.ada.token);
    expect(gh.body).toEqual({ ok: true, revoked: 'revoked' });
    const mail = await w.call('DELETE', w.api(`/plugins/${gmail}/connection`), w.ada.token);
    expect(mail.body).toEqual({ ok: true, revoked: 'revoked' });
    expect(w.fake.revokedTokens).toHaveLength(2);
    expect(await w.store.plugins.connection(id, w.ada.id)).toBeNull();
    expect(await w.store.mailAccounts.list(w.ws, w.ada.id)).toHaveLength(0);

    const log = (await w.call('GET', w.api('/connected/activity'), w.ada.token)).body.events;
    expect(log.filter((e: Json) => e.action === 'revoked')).toHaveLength(2);
  });

  it('seals credentials older versions kept as given', async () => {
    const w = await world();
    const { id } = await addGithub(w);
    const value = { header: 'Bearer old-token' };
    await w.store.plugins.saveConnection(id, w.ada.id, `plain:${JSON.stringify(value)}`);
    expect(await resealPlainSecrets(w.store, w.config.plugins.secretsKey!)).toBe(1);
    const kept = await w.store.plugins.connection(id, w.ada.id);
    expect(kept!.secret!.startsWith('v1:')).toBe(true);
    expect(unseal(kept!.secret, w.config.plugins.secretsKey)).toEqual(value);
    expect(await resealPlainSecrets(w.store, w.config.plugins.secretsKey!)).toBe(0);
  });
});
