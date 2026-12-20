/**
 * Integrations (plugins): Workspace calling other apps' MCP servers, each person with their
 * own account, against a real server and Postgres.
 * A small MCP server stands in for another app (GitHub, Slack…); for OAuth the server's own
 * `/mcp` is the other app, so the whole sign-in (discovery, registration, consent, code,
 * tokens) runs as it would against any app that follows the MCP authorization spec.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer as createHttpServer, type IncomingMessage, type Server } from 'node:http';
import { createServer, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Server as McpServer } from '@modelcontextprotocol/sdk/server/index.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { createPage, getPageContent } from '@workspace/core';
import {
  addProperty,
  addRow,
  initDatabase,
  readDatabase,
  setAutomation,
  type Automation,
} from '@workspace/database';
import { PgStore } from '@workspace/storage-remote';
import { createTestDatabase } from '@workspace/storage-remote/testing';
import type { FastifyInstance } from 'fastify';
import { afterAll, afterEach, beforeAll, describe, expect, inject, it } from 'vitest';
import * as Y from 'yjs';
import { buildServer } from './app';
import { loadConfig } from './config';
import { FsStorage } from './files';
import { seal, unseal } from './plugins/secrets';
import { TestDevice } from './sync/test-client';

let dir: string;
const cleanups: (() => Promise<unknown> | void)[] = [];
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'workspace-plugins-'));
});
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

const until = async (done: () => boolean | Promise<boolean>, what: string, ms = 15_000) => {
  const start = Date.now();
  while (!(await done())) {
    if (Date.now() - start > ms) throw new Error(`Timed out: ${what}`);
    await new Promise((r) => setTimeout(r, 25));
  }
};

const freePort = () =>
  new Promise<number>((resolve) => {
    const s = createServer().listen(0, '127.0.0.1', () => {
      const { port } = s.address() as AddressInfo;
      s.close(() => resolve(port));
    });
  });

const ROBOTS = '0e1f2a3b-0000-4000-8000-0000000000b1';
const KEY = 'k-123';

/** Another app's MCP server: `echo`, `count` and `fail`, behind an `x-api-key` header. */
async function otherApp() {
  const calls: { tool: string; args: Json }[] = [];
  const http: Server = createHttpServer(async (req: IncomingMessage, res) => {
    if (req.headers['x-api-key'] !== KEY) {
      res.writeHead(401, { 'content-type': 'application/json' }).end('{"error":"unauthorized"}');
      return;
    }
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : undefined;
    const server = new McpServer(
      { name: 'other-app', version: '1.0.0' },
      { capabilities: { tools: {} } },
    );
    server.setRequestHandler(ListToolsRequestSchema, async () => ({
      tools: [
        {
          name: 'echo',
          title: 'Echo',
          description: 'Says the text back.',
          inputSchema: {
            type: 'object',
            properties: { text: { type: 'string' } },
            required: ['text'],
          },
          annotations: { readOnlyHint: true },
        },
        {
          name: 'count',
          description: 'Adds one.',
          inputSchema: { type: 'object', properties: { n: { type: 'number' } } },
        },
        { name: 'fail', description: 'Always fails.', inputSchema: { type: 'object' } },
      ],
    }));
    server.setRequestHandler(CallToolRequestSchema, async (request) => {
      const args = (request.params.arguments ?? {}) as Json;
      calls.push({ tool: request.params.name, args });
      if (request.params.name === 'echo') {
        return { content: [{ type: 'text', text: `Echo: ${args.text}` }] };
      }
      if (request.params.name === 'count') {
        return { content: [{ type: 'text', text: String(Number(args.n) + 1) }] };
      }
      return { isError: true, content: [{ type: 'text', text: 'It broke' }] };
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
  const port = (http.address() as AddressInfo).port;
  return { url: `http://127.0.0.1:${port}/mcp`, port, calls };
}

/** An open app whose read-only `search` answers too late for Quick find. */
async function slowSearch() {
  const http: Server = createHttpServer(async (req: IncomingMessage, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : undefined;
    const server = new McpServer(
      { name: 'slow', version: '1.0.0' },
      { capabilities: { tools: {} } },
    );
    server.setRequestHandler(ListToolsRequestSchema, async () => ({
      tools: [
        {
          name: 'search',
          description: 'Searches, slowly.',
          inputSchema: { type: 'object', properties: { query: { type: 'string' } } },
          annotations: { readOnlyHint: true },
        },
      ],
    }));
    server.setRequestHandler(CallToolRequestSchema, async () => {
      await new Promise((r) => setTimeout(r, 6000));
      return { content: [{ type: 'text', text: '[]' }] };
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
  return { url: `http://127.0.0.1:${(http.address() as AddressInfo).port}/mcp` };
}

async function world(env: Record<string, string> = {}) {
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
    ...env,
  });
  const app = buildServer({
    config,
    store,
    files: new FsStorage(dir),
    mailer: null,
    jobs: { pollMs: 20, backoffMs: [50] },
    automations: { delayMs: 50 },
  });
  await app.listen({ host: '127.0.0.1', port });
  app.jobs.start();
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
    return { status: res.statusCode, body: res.json() as Json, headers: res.headers };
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
  const token = (invite.body.invites[0].link as string).split('/invite/')[1];
  expect((await call('POST', `/api/invites/${token}/accept`, bob.token)).status).toBe(200);

  const desktop = new TestDevice({
    url: `ws://127.0.0.1:${port}/api/sync/${ws}`,
    token: ada.token,
    deviceId: 'ada-desktop',
  });
  cleanups.push(() => desktop.client.stop());
  desktop.client.start();
  await until(() => desktop.client.state.state === 'live', 'desktop live');
  createPage(desktop.doc('workspace'), { id: ROBOTS, title: 'Robots' });
  const intro = new Y.XmlElement('paragraph');
  intro.insert(0, [new Y.XmlText('Arms and grippers.')]);
  getPageContent(desktop.doc(ROBOTS)).insert(0, [intro]);
  await until(() => desktop.outbox.length === 0, 'page sent');
  const api = (path: string) => `/api/workspaces/${ws}${path}`;
  return { app, store, config, base, ws, ada, bob, call, api, desktop };
}

type World = Awaited<ReturnType<typeof world>>;

const OPEN = { PLUGIN_ALLOW_PRIVATE: 'true', PLUGIN_ALLOW_HTTP: 'true' };

const press = (w: World, token: string, body: Json) =>
  w.call('POST', w.api('/buttons/plugin'), token, { docId: ROBOTS, pageId: ROBOTS, ...body });

describe('plugins', () => {
  it('owners turn one on; each person connects their own token; tools can be turned off', async () => {
    const w = await world(OPEN);
    const other = await otherApp();

    // Members can't turn integrations on; a bad header name is refused.
    const asBob = await w.call('POST', w.api('/plugins'), w.bob.token, {
      name: 'Other',
      url: other.url,
      auth: 'none',
    });
    expect(asBob.status).toBe(403);
    expect(
      (
        await w.call('POST', w.api('/plugins'), w.ada.token, {
          name: 'Other',
          url: other.url,
          auth: 'header',
          headerName: 'Host',
        })
      ).status,
    ).toBe(400);

    const made = await w.call('POST', w.api('/plugins'), w.ada.token, {
      name: 'Other app',
      url: other.url,
      auth: 'header',
      headerName: 'x-api-key',
      usableBy: 'admins',
    });
    expect(made.status).toBe(201);
    expect(made.body).toMatchObject({ status: 'new', connected: false, usableBy: 'admins' });
    const id = made.body.id as string;

    // Not connected yet: a button says to connect.
    const early = await press(w, w.ada.token, { pluginId: id, tool: 'echo', arguments: {} });
    expect(early.status).toBe(404);
    // (Its tools aren't known until someone connects.)
    expect(early.body.message).toMatch(/has no tool echo/);

    // Ada connects with her own key: its tools are listed.
    expect((await w.call('POST', w.api(`/plugins/${id}/connect`), w.ada.token, {})).status).toBe(
      400,
    );
    const connected = await w.call('POST', w.api(`/plugins/${id}/connect`), w.ada.token, {
      token: KEY,
    });
    expect(connected.status).toBe(200);
    expect(connected.body).toMatchObject({ status: 'connected', connected: true });
    expect(connected.body.tools.map((t: Json) => t.name)).toEqual(['echo', 'count', 'fail']);
    expect(connected.body.tools[0]).toMatchObject({ title: 'Echo', readOnly: true });

    // Bob sees it (to pick it) but not where it is; he can't use it yet.
    const seen = await w.call('GET', w.api('/plugins'), w.bob.token);
    expect(seen.body.canManage).toBe(false);
    expect(seen.body.plugins[0]).toMatchObject({ name: 'Other app', canUse: false });
    expect(seen.body.plugins[0].connected).toBe(false);
    expect(seen.body.plugins[0].url).toBeUndefined();
    // The key never comes back, and it's kept as given without SECRETS_KEY.
    expect(
      JSON.stringify((await w.call('GET', w.api('/plugins'), w.ada.token)).body),
    ).not.toContain(KEY);

    // Ada presses a button: the page's title goes to the tool, its answer onto the page.
    const first = await press(w, w.ada.token, {
      pluginId: id,
      tool: 'echo',
      arguments: { text: { kind: 'title' } },
      output: { kind: 'append' },
    });
    expect(first.status).toBe(200);
    expect(first.body.text).toBe('Echo: Robots');
    const second = await press(w, w.ada.token, {
      pluginId: id,
      tool: 'echo',
      arguments: { text: { kind: 'content' } },
    });
    expect(second.body.text).toContain('Echo: Robots');
    expect(other.calls.at(-1)!.args.text).toContain('Echo: Robots');

    // Bob may not, until it's shared with members; then he needs his own account.
    const refused = await press(w, w.bob.token, { pluginId: id, tool: 'echo', arguments: {} });
    expect(refused.status).toBe(404);
    expect(refused.body.message).toMatch(/owners and admins/);
    expect(
      (await w.call('POST', w.api(`/plugins/${id}/connect`), w.bob.token, { token: KEY })).status,
    ).toBe(403);
    await w.call('PATCH', w.api(`/plugins/${id}`), w.ada.token, { usableBy: 'members' });
    const unconnected = await press(w, w.bob.token, {
      pluginId: id,
      tool: 'echo',
      arguments: { text: { kind: 'fixed', value: 'hi' } },
    });
    expect(unconnected.status).toBe(409);
    expect(unconnected.body.message).toBe(
      'Connect your Other app account in Settings → Integrations',
    );
    // A wrong key: his connection needs signing in again; Ada's still works.
    const wrong = await w.call('POST', w.api(`/plugins/${id}/connect`), w.bob.token, {
      token: 'wrong',
    });
    expect(wrong.status).toBe(409);
    const bobs = (await w.call('GET', w.api('/plugins'), w.bob.token)).body.plugins[0];
    expect(bobs).toMatchObject({ status: 'needs_auth', connected: false, canUse: true });
    expect((await w.call('GET', w.api('/plugins'), w.ada.token)).body.plugins[0].status).toBe(
      'connected',
    );
    await w.call('POST', w.api(`/plugins/${id}/connect`), w.bob.token, { token: KEY });
    const allowed = await press(w, w.bob.token, {
      pluginId: id,
      tool: 'echo',
      arguments: { text: { kind: 'fixed', value: 'hi' } },
    });
    expect(allowed.body.text).toBe('Echo: hi');

    // A tool turned off: nobody calls it, and members no longer see it.
    await w.call('PATCH', w.api(`/plugins/${id}`), w.ada.token, { disabledTools: ['echo'] });
    const off = await press(w, w.bob.token, { pluginId: id, tool: 'echo', arguments: {} });
    expect(off.status).toBe(404);
    expect(
      (await w.call('GET', w.api('/plugins'), w.bob.token)).body.plugins[0].tools.map(
        (t: Json) => t.name,
      ),
    ).toEqual(['count', 'fail']);

    // A tool that fails says so.
    const failed = await press(w, w.bob.token, { pluginId: id, tool: 'fail', arguments: {} });
    expect(failed.status).toBe(502);
    expect(failed.body.message).toContain('It broke');

    // Bob disconnects: his account only.
    expect((await w.call('DELETE', w.api(`/plugins/${id}/connection`), w.bob.token)).status).toBe(
      200,
    );
    expect(
      (await press(w, w.bob.token, { pluginId: id, tool: 'count', arguments: {} })).status,
    ).toBe(409);
    expect(
      (await press(w, w.ada.token, { pluginId: id, tool: 'count', arguments: {} })).status,
    ).toBe(200);

    expect((await w.call('DELETE', w.api(`/plugins/${id}`), w.bob.token)).status).toBe(403);
    expect((await w.call('DELETE', w.api(`/plugins/${id}`), w.ada.token)).status).toBe(200);
    expect((await w.call('GET', w.api('/plugins'), w.ada.token)).body.plugins).toEqual([]);
  });

  it('turns on directory apps: once each, with their address, and an admin’s OAuth client when the app needs one', async () => {
    const w = await world();
    const add = (body: Json) => w.call('POST', w.api('/plugins'), w.ada.token, body);
    const linear = await add({ catalogKey: 'linear' });
    expect(linear.status).toBe(201);
    expect(linear.body).toMatchObject({
      catalogKey: 'linear',
      name: 'Linear',
      url: 'https://mcp.linear.app/mcp',
      auth: 'oauth',
      usableBy: 'members',
      canUse: true,
      connected: false,
      oauthClient: null,
    });
    expect(linear.body.signInUrl).toContain('/api/plugins/oauth/start?');
    expect((await add({ catalogKey: 'linear' })).body.message).toBe('Linear is on already.');
    expect((await add({ catalogKey: 'nope' })).status).toBe(400);

    // Slack doesn't let clients register themselves: an admin's client is needed.
    expect((await add({ catalogKey: 'slack' })).body.message).toMatch(/client ID and secret/);
    const slack = await add({
      catalogKey: 'slack',
      oauthClient: { clientId: 'slack-id', clientSecret: 'slack-secret' },
    });
    expect(slack.body.oauthClient).toEqual({ clientId: 'slack-id', supplied: true });
    expect(JSON.stringify(slack.body)).not.toContain('slack-secret');

    // GitHub: a token each, in the Authorization header (Bearer added).
    const github = await add({ catalogKey: 'github' });
    expect(github.body).toMatchObject({ auth: 'header', headerName: 'Authorization' });

    // Another Workspace: its address is given (and checked).
    expect((await add({ catalogKey: 'workspace' })).body.message).toMatch(/MCP address/);
    const other = await add({ catalogKey: 'workspace', url: 'https://lab.example.com/mcp' });
    expect(other.body).toMatchObject({ name: 'Another Workspace', auth: 'oauth' });

    // Members see what they may use, not the client.
    const bobs = (await w.call('GET', w.api('/plugins'), w.bob.token)).body.plugins;
    expect(bobs.map((p: Json) => p.name)).toEqual([
      'Linear',
      'Slack',
      'GitHub',
      'Another Workspace',
    ]);
    expect(bobs[1].oauthClient).toBeUndefined();
  });

  it('refuses http, and private and local addresses, unless the server allows them', async () => {
    const other = await otherApp();
    const strict = await world();
    const add = (w: World, url: string) =>
      w.call('POST', w.api('/plugins'), w.ada.token, { name: 'X', url, auth: 'none' });
    expect((await add(strict, other.url)).body.message).toMatch(/https/);
    expect((await add(strict, 'https://user:pw@example.com/mcp')).status).toBe(400);
    expect((await add(strict, 'https://10.0.0.8/mcp')).body.message).toMatch(/private/);
    expect((await add(strict, 'https://[::1]/mcp')).body.message).toMatch(/private/);

    // http allowed, private addresses not: a name that resolves to one is refused at connect.
    const httpOnly = await world({ PLUGIN_ALLOW_HTTP: 'true' });
    expect((await add(httpOnly, other.url)).body.message).toMatch(/private/);
    const named = await add(httpOnly, `http://localhost:${other.port}/mcp`);
    expect(named.status).toBe(201);
    expect(named.body.status).toBe('failing');
    expect(named.body.lastError).toMatch(/private address/);
    expect(other.calls).toEqual([]);
  });

  it('signs each person in with OAuth (the server’s own /mcp as the other app), in the browser that started it', async () => {
    const w = await world(OPEN);
    const made = await w.call('POST', w.api('/plugins'), w.ada.token, {
      name: 'Workspace',
      url: `${w.base}/mcp`,
      auth: 'oauth',
      usableBy: 'admins',
    });
    expect(made.body.status).toBe('new');
    const id = made.body.id as string;
    expect((await w.call('POST', w.api(`/plugins/${id}/connect`), w.bob.token)).status).toBe(403);

    const started = await w.call('POST', w.api(`/plugins/${id}/connect`), w.ada.token);
    const authorize = new URL(started.body.authorizationUrl as string);
    expect(authorize.origin + authorize.pathname).toBe(`${w.base}/oauth/authorize`);
    const state = authorize.searchParams.get('state')!;
    const cookie = String(started.headers['set-cookie']);
    expect(cookie).toContain(`ws_plugin_signin=${state}`);
    expect(cookie).toMatch(/SameSite=Lax/i);

    // Ada allows it (the consent page, as in her browser).
    const location = await consent(w.app, authorize, w.ada.token, w.ws);
    expect(location.pathname).toBe('/api/plugins/oauth/callback');

    // Opened in another browser (no cookie): refused.
    const elsewhere = await w.app.inject(`${location.pathname}${location.search}`);
    expect(elsewhere.statusCode).toBe(400);
    expect(elsewhere.body).toContain('wasn’t started in this browser');

    const back = await w.app.inject({
      url: `${location.pathname}${location.search}`,
      headers: { cookie: `ws_plugin_signin=${state}` },
    });
    expect(back.statusCode).toBe(200);
    expect(back.body).toContain('Connected Workspace');
    // Once only.
    const again = await w.app.inject({
      url: `${location.pathname}${location.search}`,
      headers: { cookie: `ws_plugin_signin=${state}` },
    });
    expect(again.statusCode).toBe(400);

    const plugin = (await w.call('GET', w.api('/plugins'), w.ada.token)).body.plugins[0];
    expect(plugin.status).toBe('connected');
    expect(plugin.tools.map((t: Json) => t.name)).toContain('search');

    // A button calls it: Workspace searching itself, as Ada's connection.
    const found = await press(w, w.ada.token, {
      pluginId: id,
      tool: 'search',
      arguments: { query: { kind: 'fixed', value: 'Robots' } },
    });
    expect(found.status).toBe(200);
    expect(found.body.structured.results[0]).toMatchObject({ id: ROBOTS, title: 'Robots' });

    // Bob, once he may use it, isn't connected: Ada's account isn't his.
    await w.call('PATCH', w.api(`/plugins/${id}`), w.ada.token, { usableBy: 'members' });
    const bobs = await press(w, w.bob.token, {
      pluginId: id,
      tool: 'search',
      arguments: { query: { kind: 'fixed', value: 'Robots' } },
    });
    expect(bobs.status).toBe(409);
    expect(bobs.body.message).toMatch(/Connect your Workspace account/);
    // He signs in himself: the client Workspace registered is shared, not registered again.
    const client = (await w.call('GET', w.api('/plugins'), w.ada.token)).body.plugins[0]
      .oauthClient;
    expect(client).toMatchObject({ supplied: false });
    const his = await w.call('POST', w.api(`/plugins/${id}/connect`), w.bob.token);
    const hisUrl = new URL(his.body.authorizationUrl as string);
    expect(hisUrl.searchParams.get('client_id')).toBe(client.clientId);
    const hisBack = await consent(w.app, hisUrl, w.bob.token, w.ws);
    expect(
      (
        await w.app.inject({
          url: `${hisBack.pathname}${hisBack.search}`,
          headers: { cookie: `ws_plugin_signin=${hisUrl.searchParams.get('state')}` },
        })
      ).statusCode,
    ).toBe(200);
    expect(
      (
        await press(w, w.bob.token, {
          pluginId: id,
          tool: 'search',
          arguments: { query: { kind: 'fixed', value: 'Robots' } },
        })
      ).status,
    ).toBe(200);

    // The link the apps open in a browser (the desktop app: the default browser): it needs
    // Workspace signed in there, as someone who may use it; signed in already, it connects.
    const link = new URL(plugin.signInUrl as string);
    const open = (cookie?: string) =>
      w.app.inject({ url: `${link.pathname}${link.search}`, headers: cookie ? { cookie } : {} });
    expect((await open()).statusCode).toBe(401);
    await w.call('PATCH', w.api(`/plugins/${id}`), w.ada.token, { usableBy: 'admins' });
    expect((await open(`ws_session=${w.bob.token}`)).statusCode).toBe(403);
    const reconnect = await open(`ws_session=${w.ada.token}`);
    expect(reconnect.statusCode).toBe(200);
    expect(reconnect.body).toContain('Connected');
    const fresh = await w.call('POST', w.api('/plugins'), w.ada.token, {
      name: 'Workspace again',
      url: `${w.base}/mcp`,
      auth: 'oauth',
    });
    const freshLink = new URL(fresh.body.signInUrl as string);
    const redirected = await w.app.inject({
      url: `${freshLink.pathname}${freshLink.search}`,
      headers: { cookie: `ws_session=${w.ada.token}` },
    });
    expect(redirected.statusCode).toBe(302);
    const to = new URL(redirected.headers.location as string);
    expect(to.pathname).toBe('/oauth/authorize');
    expect(String(redirected.headers['set-cookie'])).toContain(
      `ws_plugin_signin=${to.searchParams.get('state')}`,
    );

    // Each sign-in is sealed (no SECRETS_KEY: the key the server made once), apart: Ada's
    // tokens aren't Bob's.
    const adas = await w.store.plugins.connection(id, w.ada.id);
    const bobsKept = await w.store.plugins.connection(id, w.bob.id);
    expect(adas!.secret!.startsWith('v1:')).toBe(true);
    const token = (kept: typeof adas) =>
      unseal<Json>(kept!.secret, w.config.plugins.secretsKey)!.oauth.tokens.access_token;
    expect(token(adas)).toBeTruthy();
    expect(token(bobsKept)).toBeTruthy();
    expect(token(adas)).not.toBe(token(bobsKept));
  });

  it('uses the OAuth client an admin registered with the app, instead of registering one', async () => {
    const w = await world(OPEN);
    // Registered by hand, as an admin would in the app's developer settings.
    const registered = await w.app.inject({
      method: 'POST',
      url: '/oauth/register',
      payload: {
        client_name: 'Workspace (lab)',
        redirect_uris: [`${w.base}/api/plugins/oauth/callback`],
        grant_types: ['authorization_code', 'refresh_token'],
        response_types: ['code'],
        token_endpoint_auth_method: 'none',
      },
    });
    expect(registered.statusCode).toBe(201);
    const clientId = (registered.json() as Json).client_id as string;
    const made = await w.call('POST', w.api('/plugins'), w.ada.token, {
      name: 'Lab',
      url: `${w.base}/mcp`,
      auth: 'oauth',
      oauthClient: { clientId },
    });
    expect(made.body.oauthClient).toEqual({ clientId, supplied: true });
    const id = made.body.id as string;
    const started = await w.call('POST', w.api(`/plugins/${id}/connect`), w.bob.token);
    const authorize = new URL(started.body.authorizationUrl as string);
    expect(authorize.searchParams.get('client_id')).toBe(clientId);
    const back = await consent(w.app, authorize, w.bob.token, w.ws);
    const done = await w.app.inject({
      url: `${back.pathname}${back.search}`,
      headers: { cookie: `ws_plugin_signin=${authorize.searchParams.get('state')}` },
    });
    expect(done.body).toContain('Connected Lab');
    const listed = (await w.call('GET', w.api('/plugins'), w.ada.token)).body.plugins[0];
    expect(listed.oauthClient).toEqual({ clientId, supplied: true });
    // Taken away: the next sign-in registers Workspace itself.
    await w.call('PATCH', w.api(`/plugins/${id}`), w.ada.token, { oauthClient: null });
    const again = await w.call('POST', w.api(`/plugins/${id}/connect`), w.ada.token);
    expect(new URL(again.body.authorizationUrl as string).searchParams.get('client_id')).not.toBe(
      clientId,
    );
  });

  it('an automation calls an integration as its maker’s account when a page is added, and writes the answer into it', async () => {
    const w = await world(OPEN);
    const other = await otherApp();
    const made = await w.call('POST', w.api('/plugins'), w.ada.token, {
      name: 'Other app',
      url: other.url,
      auth: 'header',
      headerName: 'x-api-key',
    });
    const pluginId = made.body.id as string;
    await w.call('POST', w.api(`/plugins/${pluginId}/connect`), w.ada.token, { token: KEY });
    createPage(w.desktop.doc('workspace'), { id: 'tasks', title: 'Tasks', kind: 'database' });
    const db = w.desktop.doc('tasks');
    initDatabase(db, { databaseId: 'tasks' });
    const points = addProperty(db, { name: 'Points', type: 'number' });
    const next = addProperty(db, { name: 'Next', type: 'number' });
    const said = addProperty(db, { name: 'Said', type: 'text' });
    const automation: Automation = {
      id: 'a1',
      name: 'Count up',
      enabled: true,
      trigger: { kind: 'pageAdded' },
      condition: null,
      actions: [
        {
          kind: 'plugin',
          pluginId,
          tool: 'count',
          arguments: { n: { kind: 'property', propertyId: points } },
          output: { kind: 'property', propertyId: next },
        },
        {
          kind: 'plugin',
          pluginId,
          tool: 'echo',
          arguments: { text: { kind: 'title' } },
          output: { kind: 'property', propertyId: said },
        },
      ],
      createdBy: w.ada.id,
      createdAt: Date.now(),
    };
    setAutomation(db, automation);
    await until(() => w.desktop.outbox.length === 0, 'database sent');
    addRow(db, { id: 'r1', actor: w.ada.id, title: 'Grease the gears', values: { [points]: 41 } });
    await until(() => w.desktop.outbox.length === 0, 'row sent');

    const row = async () => {
      const doc = new Y.Doc();
      const update = await w.store.docState(w.ws, 'tasks');
      if (update) Y.applyUpdate(doc, update);
      return readDatabase(doc).rows.find((r) => r.id === 'r1');
    };
    await until(async () => (await row())?.values[said] !== undefined, 'the answers written');
    const r = (await row())!;
    expect(r.values[next]).toBe(42);
    expect(r.values[said]).toBe('Echo: Grease the gears');
    expect(other.calls.map((c) => c.args)).toEqual([{ n: 41 }, { text: 'Grease the gears' }]);
  });

  it('runs tools that only read from a page, as the person, and searches their connected apps', async () => {
    const w = await world(OPEN);
    const other = await otherApp();
    const slow = await slowSearch();
    const made = await w.call('POST', w.api('/plugins'), w.ada.token, {
      name: 'Other app',
      url: other.url,
      auth: 'header',
      headerName: 'x-api-key',
    });
    const id = made.body.id as string;
    const run = (token: string, body: Json, pluginId = id) =>
      w.call('POST', w.api(`/plugins/${pluginId}/run`), token, body);

    // Not connected yet (its tools aren't known either).
    expect((await run(w.ada.token, { tool: 'echo' })).status).toBe(404);
    await w.call('POST', w.api(`/plugins/${id}/connect`), w.ada.token, { token: KEY });
    const echoed = await run(w.ada.token, { tool: 'echo', arguments: { text: 'hi' } });
    expect(echoed.status).toBe(200);
    expect(echoed.body).toMatchObject({ text: 'Echo: hi', markdown: 'Echo: hi' });
    // Bob hasn't connected his account.
    expect((await run(w.bob.token, { tool: 'echo', arguments: { text: 'hi' } })).status).toBe(409);
    // A tool that changes things isn't run from a page; one turned off isn't run at all.
    const write = await run(w.ada.token, { tool: 'count', arguments: { n: 1 } });
    expect(write.status).toBe(403);
    expect(write.body.message).toMatch(/use it in a button/);
    await w.call('PATCH', w.api(`/plugins/${id}`), w.ada.token, { disabledTools: ['echo'] });
    expect((await run(w.ada.token, { tool: 'echo', arguments: { text: 'hi' } })).status).toBe(404);
    expect(other.calls.map((c) => c.tool)).toEqual(['echo']);

    // Quick find: Workspace's own /mcp (connected with OAuth) and an app that's too slow.
    const self = await w.call('POST', w.api('/plugins'), w.ada.token, {
      name: 'Lab',
      url: `${w.base}/mcp`,
      auth: 'oauth',
    });
    const started = await w.call('POST', w.api(`/plugins/${self.body.id}/connect`), w.ada.token);
    const authorize = new URL(started.body.authorizationUrl as string);
    const back = await consent(w.app, authorize, w.ada.token, w.ws);
    await w.app.inject({
      url: `${back.pathname}${back.search}`,
      headers: { cookie: `ws_plugin_signin=${authorize.searchParams.get('state')}` },
    });
    await w.call('POST', w.api('/plugins'), w.ada.token, {
      name: 'Slow app',
      url: slow.url,
      auth: 'none',
    });
    const search = (token: string) => w.call('GET', w.api('/plugins/search?q=Robots'), token);
    const started2 = Date.now();
    const found = await search(w.ada.token);
    expect(Date.now() - started2).toBeLessThan(8000);
    expect(found.status).toBe(200);
    expect(found.body.results[0]).toMatchObject({ app: 'Lab', title: 'Robots' });
    expect(found.body.results[0].url).toContain(ROBOTS);
    expect(found.body.failed).toEqual([
      { pluginId: expect.any(String), app: 'Slow app', message: 'It took too long' },
    ]);
    // One app only (the insert dialog): the slow one isn't asked.
    const lab = found.body.results[0].pluginId as string;
    const one = await w.call('GET', w.api(`/plugins/search?q=Robots&plugin=${lab}`), w.ada.token);
    expect(one.body.results[0]).toMatchObject({ app: 'Lab', title: 'Robots' });
    expect(one.body.failed).toEqual([]);
    // A link to a page there: its preview, read by the app it belongs to (as Ada).
    const preview = (token: string, url: string) =>
      w.call('POST', w.api('/plugins/preview'), token, { url });
    const pageLink = `${w.base}/w/${w.ws}#page=${ROBOTS}`;
    expect((await preview(w.ada.token, pageLink)).body.preview).toEqual({
      url: pageLink,
      title: 'Robots',
      description: 'Arms and grippers.',
      image: null,
      icon: null,
      siteName: 'Lab',
    });
    expect((await preview(w.ada.token, 'https://example.com/a')).body.preview).toBe(null);
    expect((await preview(w.bob.token, pageLink)).body.preview).toBe(null);

    // Bob has no connections: only the open app is searched (and it's slow).
    const bobs = await search(w.bob.token);
    expect(bobs.body.results).toEqual([]);
    expect(bobs.body.failed.map((f: Json) => f.app)).toEqual(['Slow app']);
  });

  it('seals secrets with SECRETS_KEY, and only that key opens them', () => {
    const key = 'x'.repeat(40);
    const sealed = seal({ header: KEY }, key);
    expect(sealed.startsWith('v1:')).toBe(true);
    expect(sealed).not.toContain(KEY);
    expect(unseal(sealed, key)).toEqual({ header: KEY });
    expect(() => unseal(sealed, 'y'.repeat(40))).toThrow(/another SECRETS_KEY/);
    expect(() => unseal(sealed, null)).toThrow(/SECRETS_KEY is needed/);
    // Never kept as given; what older versions kept that way is still readable.
    expect(() => seal({ header: KEY }, null)).toThrow(/No key/);
    expect(unseal(`plain:${JSON.stringify({ header: KEY })}`, key)).toEqual({ header: KEY });
  });
});

/** Ada in her browser: the consent page, then Allow; where it sends her back to. */
async function consent(app: FastifyInstance, authorizeUrl: URL, session: string, ws: string) {
  const page = await app.inject({
    method: 'GET',
    url: `${authorizeUrl.pathname}${authorizeUrl.search}`,
    headers: { cookie: `ws_session=${session}` },
  });
  expect(page.statusCode).toBe(200);
  const csrf = page.cookies.find((c) => c.name === 'ws_oauth_csrf')!.value;
  const fields = Object.fromEntries(
    [...page.body.matchAll(/<input type="hidden" name="([^"]+)" value="([^"]*)">/g)].map((m) => [
      m[1]!,
      m[2]!.replace(/&#(\d+);/g, (_, c) => String.fromCharCode(Number(c))),
    ]),
  );
  const answer = await app.inject({
    method: 'POST',
    url: '/oauth/authorize',
    headers: {
      cookie: `ws_session=${session}; ws_oauth_csrf=${csrf}`,
      'content-type': 'application/x-www-form-urlencoded',
    },
    payload: new URLSearchParams({
      ...fields,
      workspace: ws,
      access: 'write',
      decision: 'allow',
    }).toString(),
  });
  expect(answer.statusCode).toBe(303);
  return new URL(answer.headers.location as string);
}
