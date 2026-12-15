/**
 * AI agents over MCP with OAuth sign-in, against a real server and Postgres. The MCP SDK's
 * own client (as ChatGPT, Claude or Gemini CLI would run it) discovers the server, registers,
 * sends the person to sign in and allow it (played here with their session cookie), takes the
 * code, and works in the workspace as that person.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import type { OAuthClientProvider } from '@modelcontextprotocol/sdk/client/auth.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type {
  OAuthClientInformationMixed,
  OAuthClientMetadata,
  OAuthTokens,
} from '@modelcontextprotocol/sdk/shared/auth.js';
import { createPage } from '@workspace/core';
import { PgStore } from '@workspace/storage-remote';
import { createTestDatabase } from '@workspace/storage-remote/testing';
import type { FastifyInstance } from 'fastify';
import { afterAll, afterEach, beforeAll, describe, expect, inject, it } from 'vitest';
import { buildServer } from './app';
import { loadConfig } from './config';
import { FsStorage } from './files';
import { TestDevice } from './sync/test-client';

let dir: string;
const cleanups: (() => Promise<unknown> | void)[] = [];
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'workspace-agents-'));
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
    await new Promise((r) => setTimeout(r, 20));
  }
};

/** An MCP client closed, but never waited on for long (the app's close drops it anyway). */
const closeClient = (client: Client) =>
  Promise.race([client.close(), new Promise((r) => setTimeout(r, 2000))]);

const freePort = () =>
  new Promise<number>((resolve) => {
    const s = createServer().listen(0, '127.0.0.1', () => {
      const { port } = s.address() as AddressInfo;
      s.close(() => resolve(port));
    });
  });

const ROBOTS = '0e1f2a3b-0000-4000-8000-0000000000a1';
const CALLBACK = 'http://127.0.0.1:7777/callback';

async function world(metadata: Record<string, unknown> = {}) {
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
  });
  const app = buildServer({
    config,
    store,
    files: new FsStorage(dir),
    mailer: null,
    agents: {
      fetchMetadata: async (url) => {
        if (!(url in metadata)) throw new Error('not found');
        return metadata[url];
      },
    },
  });
  await app.listen({ host: '127.0.0.1', port });
  // The app first (its open MCP streams dropped, so closing never waits on one), then the pool.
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
  const ws = (await call('POST', '/api/workspaces', ada.token, { name: 'Lab' })).body.workspace
    .id as string;
  // Ada's desktop, live: it has a page, and sees what agents do.
  const desktop = new TestDevice({
    url: `ws://127.0.0.1:${port}/api/sync/${ws}`,
    token: ada.token,
    deviceId: 'ada-desktop',
  });
  cleanups.push(() => desktop.client.stop());
  desktop.client.start();
  await until(() => desktop.client.state.state === 'live', 'desktop live');
  createPage(desktop.doc('workspace'), { id: ROBOTS, title: 'Robots' });
  await until(() => desktop.outbox.length === 0, 'page sent');
  return { app, store, base, ws, ada, signup, call, desktop };
}

/** Ada in her browser: the consent page, then Allow (or Cancel). */
async function consent(
  app: FastifyInstance,
  authorizeUrl: URL,
  session: string,
  choice: { workspace: string; access: 'read' | 'write'; decision?: 'allow' | 'deny' },
) {
  const page = await app.inject({
    method: 'GET',
    url: `${authorizeUrl.pathname}${authorizeUrl.search}`,
    headers: { cookie: `ws_session=${session}` },
  });
  expect(page.statusCode).toBe(200);
  expect(page.headers['content-security-policy']).toContain("frame-ancestors 'none'");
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
      workspace: choice.workspace,
      access: choice.access,
      decision: choice.decision ?? 'allow',
    }).toString(),
  });
  expect(answer.statusCode).toBe(303);
  return { page: page.body, location: new URL(answer.headers.location as string) };
}

/** An MCP client with the SDK's OAuth support, its state kept in memory. */
function agent(base: string, scope = 'workspace:read workspace:write') {
  let info: OAuthClientInformationMixed | undefined;
  let tokens: OAuthTokens | undefined;
  let verifier = '';
  let authorizeUrl: URL | null = null;
  const provider: OAuthClientProvider = {
    get redirectUrl() {
      return CALLBACK;
    },
    get clientMetadata(): OAuthClientMetadata {
      return {
        client_name: 'Test agent',
        redirect_uris: [CALLBACK],
        grant_types: ['authorization_code', 'refresh_token'],
        response_types: ['code'],
        token_endpoint_auth_method: 'none',
        scope,
      };
    },
    clientInformation: () => info,
    saveClientInformation: (i) => void (info = i),
    tokens: () => tokens,
    saveTokens: (t) => void (tokens = t),
    redirectToAuthorization: (url) => void (authorizeUrl = url),
    saveCodeVerifier: (v) => void (verifier = v),
    codeVerifier: () => verifier,
  };
  const transport = () =>
    new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { authProvider: provider });
  return {
    provider,
    transport,
    authorizeUrl: () => authorizeUrl!,
    tokens: () => tokens,
    info: () => info,
  };
}

/** Connect an agent all the way: discovery, registration, consent, code, tokens. */
async function connectAgent(
  w: Awaited<ReturnType<typeof world>>,
  access: 'read' | 'write',
  scope?: string,
) {
  const a = agent(w.base, scope);
  const first = a.transport();
  await expect(new Client({ name: 'agent', version: '1' }).connect(first)).rejects.toThrow(
    /Unauthorized/,
  );
  const url = a.authorizeUrl();
  const { page, location } = await consent(w.app, url, w.ada.token, { workspace: w.ws, access });
  expect(page).toContain('Connect <b>Test agent</b> to Workspace?');
  expect(location.origin + location.pathname).toBe(CALLBACK);
  expect(location.searchParams.get('iss')).toBe(w.base);
  expect(location.searchParams.get('state')).toBe(url.searchParams.get('state'));
  await first.finishAuth(location.searchParams.get('code')!);
  const client = new Client({ name: 'agent', version: '1' });
  await client.connect(a.transport());
  cleanups.push(() => closeClient(client));
  return { ...a, client };
}

describe('AI agents over MCP', () => {
  it('describe how to sign in, as the MCP authorization spec asks', async () => {
    const w = await world();
    const unauthorized = await w.app.inject({ method: 'POST', url: '/mcp', payload: {} });
    expect(unauthorized.statusCode).toBe(401);
    expect(unauthorized.headers['www-authenticate']).toBe(
      `Bearer resource_metadata="${w.base}/.well-known/oauth-protected-resource/mcp", scope="workspace:read workspace:write"`,
    );
    const resource = await w.app.inject('/.well-known/oauth-protected-resource/mcp');
    expect(resource.json()).toMatchObject({
      resource: `${w.base}/mcp`,
      authorization_servers: [w.base],
      scopes_supported: ['workspace:read', 'workspace:write'],
    });
    const meta = (await w.app.inject('/.well-known/oauth-authorization-server')).json();
    expect(meta).toMatchObject({
      issuer: w.base,
      code_challenge_methods_supported: ['S256'],
      client_id_metadata_document_supported: true,
      authorization_response_iss_parameter_supported: true,
      registration_endpoint: `${w.base}/oauth/register`,
    });
    // A browser page on another site can't drive it.
    const foreign = await w.app.inject({
      method: 'POST',
      url: '/mcp',
      headers: { origin: 'https://evil.example' },
      payload: {},
    });
    expect(foreign.statusCode).toBe(403);
  });

  it('connect through sign-in and consent, then work as the person, live', async () => {
    const w = await world();
    const { client, tokens } = await connectAgent(w, 'write');
    expect(tokens()!.scope).toBe('workspace:read workspace:write');

    const found = (await client.callTool({ name: 'search', arguments: { query: 'Robots' } }))
      .structuredContent as Json;
    expect(found.results).toEqual([
      { id: ROBOTS, title: 'Robots', url: `${w.base}/w/${w.ws}#page=${ROBOTS}` },
    ]);
    const made = (
      await client.callTool({
        name: 'create_page',
        arguments: {
          parent_id: ROBOTS,
          parent_type: 'page',
          title: 'Sprint plan',
          content: '- Wire the gripper\n- Tune the PID',
        },
      })
    ).structuredContent as Json;
    // On Ada's desktop, at once.
    await until(
      () =>
        desktop(w)
          .doc('workspace')
          .getMap('pages')
          .has(made.id as string),
      'the page reaches the desktop',
    );
    const read = (await client.callTool({ name: 'fetch', arguments: { id: made.id } }))
      .structuredContent as Json;
    expect(read.text).toContain('Tune the PID');

    // Ada sees and ends the connection.
    const list = await w.call('GET', '/api/agents/connections', w.ada.token);
    expect(list.body.connections).toEqual([
      expect.objectContaining({
        app: 'Test agent',
        access: 'write',
        workspace: { id: w.ws, name: 'Lab' },
      }),
    ]);
    const id = list.body.connections[0].id as string;
    expect((await w.call('DELETE', `/api/agents/connections/${id}`, w.ada.token)).status).toBe(200);
    await expect(client.callTool({ name: 'search', arguments: { query: '' } })).rejects.toThrow();
  });

  it('read-only connections can’t write, and are told what scope to ask for', async () => {
    const w = await world();
    const { client, tokens } = await connectAgent(w, 'read', 'workspace:read');
    expect(tokens()!.scope).toBe('workspace:read');
    const names = (await client.listTools()).tools.map((t) => t.name);
    expect(names).toContain('fetch');
    expect(names).not.toContain('create_page');
    // Calling a write tool anyway: 403 insufficient_scope, per the spec.
    const res = await w.app.inject({
      method: 'POST',
      url: '/mcp',
      headers: {
        authorization: `Bearer ${tokens()!.access_token}`,
        accept: 'application/json, text/event-stream',
        'content-type': 'application/json',
      },
      payload: {
        jsonrpc: '2.0',
        id: 9,
        method: 'tools/call',
        params: { name: 'create_page', arguments: { parent_id: ROBOTS, parent_type: 'page' } },
      },
    });
    expect(res.statusCode).toBe(403);
    expect(res.headers['www-authenticate']).toMatch(/error="insufficient_scope"/);
  });

  it('refuses codes and tokens that are wrong, reused or for elsewhere', async () => {
    const w = await world();
    const a = agent(w.base);
    await expect(new Client({ name: 'x', version: '1' }).connect(a.transport())).rejects.toThrow();
    const url = a.authorizeUrl();
    const { location } = await consent(w.app, url, w.ada.token, {
      workspace: w.ws,
      access: 'write',
    });
    const code = location.searchParams.get('code')!;
    const clientId = (a.info() as { client_id: string }).client_id;
    const token = (body: Record<string, string>) =>
      w.app.inject({
        method: 'POST',
        url: '/oauth/token',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        payload: new URLSearchParams(body).toString(),
      });
    const exchange = {
      grant_type: 'authorization_code',
      code,
      client_id: clientId,
      redirect_uri: CALLBACK,
      resource: `${w.base}/mcp`,
    };
    // The wrong verifier spends the code.
    const wrong = await token({ ...exchange, code_verifier: 'x'.repeat(43) });
    expect(wrong.json()).toMatchObject({ error: 'invalid_grant' });
    expect(
      (await token({ ...exchange, code_verifier: await a.provider.codeVerifier() })).json(),
    ).toMatchObject({ error: 'invalid_grant' });
    // A token for another resource is refused.
    expect(
      (
        await token({ ...exchange, resource: 'https://other.example/mcp', code_verifier: 'y' })
      ).json(),
    ).toMatchObject({ error: 'invalid_target' });
    // An unknown client, or an unregistered redirect, gets a page here: never a redirect.
    const bad = await w.app.inject(
      `/oauth/authorize?client_id=nope&redirect_uri=${encodeURIComponent('https://evil.example/cb')}&response_type=code`,
    );
    expect(bad.statusCode).toBe(400);
    expect(bad.headers.location).toBeUndefined();
    const evil = await w.app.inject(
      `/oauth/authorize?client_id=${clientId}&redirect_uri=${encodeURIComponent('https://evil.example/cb')}&response_type=code`,
    );
    expect(evil.statusCode).toBe(400);
    // No PKCE: back to the app with an error.
    const noPkce = await w.app.inject(
      `/oauth/authorize?client_id=${clientId}&redirect_uri=${encodeURIComponent(CALLBACK)}&response_type=code&state=s1`,
    );
    expect(noPkce.statusCode).toBe(302);
    const back = new URL(noPkce.headers.location as string);
    expect(back.searchParams.get('error')).toBe('invalid_request');
    expect(back.searchParams.get('state')).toBe('s1');
    expect(back.searchParams.get('iss')).toBe(w.base);
    // Signed out: to the web sign-in, coming back here after.
    const signedOut = await w.app.inject(`${url.pathname}${url.search}`);
    expect(signedOut.statusCode).toBe(302);
    expect(signedOut.headers.location).toBe(
      `/?next=${encodeURIComponent(`${url.pathname}${url.search}`)}`,
    );
    // A consent post without the page's token is refused.
    const forged = await w.app.inject({
      method: 'POST',
      url: '/oauth/authorize',
      headers: {
        cookie: `ws_session=${w.ada.token}`,
        'content-type': 'application/x-www-form-urlencoded',
      },
      payload: `${url.search.slice(1)}&workspace=${w.ws}&access=write&decision=allow&csrf=abc`,
    });
    expect(forged.statusCode).toBe(400);
  });

  it('rotate refresh tokens; a reused one ends the connection', async () => {
    const w = await world();
    const { tokens, info } = await connectAgent(w, 'read');
    const clientId = (info() as { client_id: string }).client_id;
    const refresh = (value: string) =>
      w.app.inject({
        method: 'POST',
        url: '/oauth/token',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        payload: new URLSearchParams({
          grant_type: 'refresh_token',
          refresh_token: value,
          client_id: clientId,
        }).toString(),
      });
    const first = tokens()!.refresh_token!;
    const next = (await refresh(first)).json() as Json;
    expect(next).toMatchObject({ token_type: 'Bearer', scope: 'workspace:read' });
    expect((await refresh(first)).json()).toMatchObject({ error: 'invalid_grant' });
    // Everything from that connection stops.
    expect((await refresh(next.refresh_token)).json()).toMatchObject({ error: 'invalid_grant' });
    const res = await w.app.inject({
      method: 'POST',
      url: '/mcp',
      headers: { authorization: `Bearer ${next.access_token}` },
      payload: {},
    });
    expect(res.statusCode).toBe(401);
  });

  it('take client metadata documents, and the workspace’s switch', async () => {
    const id = 'https://agent.example/oauth/client.json';
    const w = await world({
      [id]: { client_id: id, client_name: 'Metadata agent', redirect_uris: [CALLBACK] },
      'https://liar.example/client.json': {
        client_id: 'https://other.example/client.json',
        client_name: 'Liar',
        redirect_uris: [CALLBACK],
      },
    });
    const params = (clientId: string) =>
      new URLSearchParams({
        client_id: clientId,
        redirect_uri: CALLBACK,
        response_type: 'code',
        code_challenge: 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM',
        code_challenge_method: 'S256',
        state: 'st',
        resource: `${w.base}/mcp`,
      });
    const { page } = await consent(
      w.app,
      new URL(`${w.base}/oauth/authorize?${params(id)}`),
      w.ada.token,
      {
        workspace: w.ws,
        access: 'read',
      },
    );
    expect(page).toContain('Metadata agent');
    const liar = await w.app.inject({
      url: `/oauth/authorize?${params('https://liar.example/client.json')}`,
      headers: { cookie: `ws_session=${w.ada.token}` },
    });
    expect(liar.statusCode).toBe(400);
    expect(liar.body).toContain('names another client id');

    // Owners turn agents off: consent can't pick the workspace, and tokens stop working.
    const { tokens } = await connectAgent(w, 'read');
    expect(
      (await w.call('PUT', `/api/workspaces/${w.ws}/agents`, w.ada.token, { allowed: false })).body,
    ).toEqual({ allowed: false });
    const off = await w.app.inject({
      method: 'POST',
      url: '/mcp',
      headers: { authorization: `Bearer ${tokens()!.access_token}` },
      payload: {},
    });
    expect(off.statusCode).toBe(403);
    const bob = await w.signup('bob');
    expect(
      (await w.call('PUT', `/api/workspaces/${w.ws}/agents`, bob.token, { allowed: true })).status,
    ).toBe(404);
  });
});

describe('AI agents with an integration token', () => {
  it('work as the integration’s bot, seeing only what is shared with it', async () => {
    const w = await world();
    const made = await w.call('POST', `/api/workspaces/${w.ws}/integrations`, w.ada.token, {
      name: 'Grok bot',
    });
    const token = made.body.token as string;
    const client = new Client({ name: 'api-agent', version: '1' });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(`${w.base}/mcp`), {
        requestInit: { headers: { authorization: `Bearer ${token}` } },
      }),
    );
    cleanups.push(() => closeClient(client));
    expect((await client.listTools()).tools.map((t) => t.name)).toContain('create_page');
    // Nothing is shared with it yet.
    const found = (await client.callTool({ name: 'search', arguments: { query: 'Robots' } }))
      .structuredContent as Json;
    expect(found.results).toEqual([]);
    const bad = await w.app.inject({
      method: 'POST',
      url: '/mcp',
      headers: { authorization: 'Bearer ntn_nope' },
      payload: {},
    });
    expect(bad.statusCode).toBe(401);
  });
});

const desktop = (w: Awaited<ReturnType<typeof world>>) => w.desktop;
