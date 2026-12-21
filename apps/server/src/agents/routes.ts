/**
 * AI agents (ChatGPT, Claude, Gemini, Grok, ...) connect to Workspace over MCP at `/mcp`,
 * signed in with OAuth 2.1 as the MCP authorization spec describes. The server is both the
 * protected resource and its own authorization server:
 *
 * - Discovery: `/.well-known/oauth-protected-resource[/mcp]` (RFC 9728) and
 *   `/.well-known/oauth-authorization-server` (RFC 8414; also served as OpenID discovery).
 * - Clients: Dynamic Client Registration (`POST /oauth/register`) or a Client ID Metadata
 *   Document (an https client id); public clients with PKCE (S256 only).
 * - `GET /oauth/authorize`: signed out, the web sign-in (password or SSO) comes first; then a
 *   consent page: which workspace, and "Read only" or "Read and edit". The answer redirects
 *   with `code`, `state` and `iss` (RFC 9207).
 * - `POST /oauth/token`: the code (with its verifier and `resource`), or a refresh token
 *   (rotated; reuse revokes the connection). `POST /oauth/revoke` (RFC 7009).
 * - `/mcp`: Streamable HTTP; the token's connection decides the person, the workspace and
 *   whether the write tools exist. The agent acts as that person, with their access.
 * - The web clipper (`apps/clipper`) signs in the same way for `resource=<server>/api/clip`:
 *   its tokens only work there (`clip/routes.ts`), and it isn't an AI app, so a workspace that
 *   turned AI apps off still lets people clip into it.
 * - `GET|DELETE /api/agents/connections[/:id]`: one's own connections;
 *   `GET|PUT /api/workspaces/:id/agents`: whether agents may connect to a workspace.
 */
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import {
  ApiView,
  RouteTable,
  databaseRoutes,
  pageRoutes,
  searchRoutes,
  userRoutes,
  type ApiClient,
} from '@workspace/api-core';
import { blockRoutes, commentRoutes, markdownRoutes } from '@workspace/api-core/content';
import { callsWriteTool, handleMcpRequest } from '@workspace/mcp';
import { contextForAi } from '../connected/search';
import type {
  AgentConnection,
  AgentScope,
  MemberRole,
  OAuthClient,
} from '@workspace/storage-remote';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { authenticate, fail, requireUser } from '../auth/context';
import type { ServerContext } from '../context';
import { RateLimiter } from '../api/plugin';
import { serverApiHost } from '../api/host';
import { VERSION } from '../version';
import {
  ClientError,
  fetchMetadataDocument,
  redirectAllowed,
  resolveClient,
  validRedirectUri,
  type MetadataFetcher,
} from './clients';

export interface AgentOptions {
  /** How client metadata documents are fetched (tests serve their own). */
  fetchMetadata?: MetadataFetcher;
}

const CODE_TTL_MS = 2 * 60_000;
const TOKENS = { accessMs: 60 * 60_000, refreshMs: 60 * 24 * 60 * 60_000 };
const CSRF_COOKIE = 'ws_oauth_csrf';
const SCOPES = ['workspace:read', 'workspace:write'] as const;
const API_VERSION = '2022-06-28';
const AUTH_RATE = { max: 30, timeWindow: '1 minute' };

const scopeString = (scope: AgentScope) =>
  scope === 'write' ? 'workspace:read workspace:write' : 'workspace:read';

const escapeHtml = (text: string) => text.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

const s256 = (verifier: string) => createHash('sha256').update(verifier).digest('base64url');

const sameString = (a: string, b: string) => {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
};

/** The `/v1` routes the tools call (all of them: the server has the editor). */
const routes = new RouteTable();
for (const add of [
  userRoutes,
  pageRoutes,
  databaseRoutes,
  searchRoutes,
  markdownRoutes,
  commentRoutes,
  blockRoutes,
]) {
  add(routes.router);
}

interface AuthorizeParams {
  response_type?: string;
  client_id?: string;
  redirect_uri?: string;
  state?: string;
  code_challenge?: string;
  code_challenge_method?: string;
  scope?: string;
  resource?: string;
}

export function agentRoutes(app: FastifyInstance, ctx: ServerContext, options: AgentOptions = {}) {
  const { store, config } = ctx;
  const issuer = config.publicUrl;
  const resource = `${config.publicUrl}/mcp`;
  const clipResource = `${config.publicUrl}/api/clip`;
  const RESOURCES = [resource, clipResource];
  const resourceMetadata = `${config.publicUrl}/.well-known/oauth-protected-resource/mcp`;
  const fetchMetadata = options.fetchMetadata ?? fetchMetadataDocument;
  const host = serverApiHost(ctx);
  const limiter = new RateLimiter(5, 60);
  const signedIn = requireUser(ctx);

  // Form bodies (the token, revoke and consent endpoints), here only.
  app.addContentTypeParser(
    'application/x-www-form-urlencoded',
    { parseAs: 'string', bodyLimit: 64 * 1024 },
    (_request, body, done) => done(null, Object.fromEntries(new URLSearchParams(body as string))),
  );

  /** Discovery, registration and tokens are called from any origin (no cookies involved). */
  const openCors = (reply: FastifyReply) =>
    reply
      .header('access-control-allow-origin', '*')
      .header('access-control-allow-headers', 'authorization, content-type, mcp-protocol-version')
      .header('access-control-allow-methods', 'GET, POST, OPTIONS');
  for (const path of [
    '/.well-known/oauth-protected-resource',
    '/.well-known/oauth-protected-resource/mcp',
    '/.well-known/oauth-authorization-server',
    '/.well-known/openid-configuration',
    '/oauth/register',
    '/oauth/token',
    '/oauth/revoke',
  ]) {
    app.options(path, async (_request, reply) => openCors(reply).code(204).send());
  }

  // --- Discovery ------------------------------------------------------------------------

  const protectedResource = async (_request: FastifyRequest, reply: FastifyReply) =>
    openCors(reply).send({
      resource,
      authorization_servers: [issuer],
      scopes_supported: SCOPES,
      bearer_methods_supported: ['header'],
      resource_name: 'Workspace',
      resource_documentation: `${config.publicUrl}/`,
    });
  app.get('/.well-known/oauth-protected-resource', protectedResource);
  app.get('/.well-known/oauth-protected-resource/mcp', protectedResource);

  const serverMetadata = async (_request: FastifyRequest, reply: FastifyReply) =>
    openCors(reply).send({
      issuer,
      authorization_endpoint: `${issuer}/oauth/authorize`,
      token_endpoint: `${issuer}/oauth/token`,
      registration_endpoint: `${issuer}/oauth/register`,
      revocation_endpoint: `${issuer}/oauth/revoke`,
      scopes_supported: SCOPES,
      response_types_supported: ['code'],
      response_modes_supported: ['query'],
      grant_types_supported: ['authorization_code', 'refresh_token'],
      code_challenge_methods_supported: ['S256'],
      token_endpoint_auth_methods_supported: ['none'],
      revocation_endpoint_auth_methods_supported: ['none'],
      client_id_metadata_document_supported: true,
      authorization_response_iss_parameter_supported: true,
    });
  app.get('/.well-known/oauth-authorization-server', serverMetadata);
  app.get('/.well-known/openid-configuration', serverMetadata);

  // --- Dynamic Client Registration ------------------------------------------------------

  app.post<{ Body: Record<string, unknown> | undefined }>(
    '/oauth/register',
    { config: { rateLimit: AUTH_RATE } },
    async (request, reply) => {
      openCors(reply).header('cache-control', 'no-store');
      const body = request.body ?? {};
      const redirects = body.redirect_uris;
      if (
        !Array.isArray(redirects) ||
        redirects.length === 0 ||
        redirects.length > 20 ||
        !redirects.every(validRedirectUri)
      ) {
        return reply.code(400).send({
          error: 'invalid_redirect_uri',
          error_description:
            'redirect_uris should be https URLs, or http on 127.0.0.1 or localhost.',
        });
      }
      const name =
        typeof body.client_name === 'string' && body.client_name.trim()
          ? body.client_name.trim().slice(0, 100)
          : 'An AI app';
      const uri =
        typeof body.client_uri === 'string' && /^https:\/\//.test(body.client_uri)
          ? body.client_uri.slice(0, 500)
          : null;
      const id = await store.agents.registerClient({ name, uri, redirectUris: redirects });
      return reply.code(201).send({
        client_id: id,
        client_id_issued_at: Math.floor(Date.now() / 1000),
        client_name: name,
        ...(uri && { client_uri: uri }),
        redirect_uris: redirects,
        grant_types: ['authorization_code', 'refresh_token'],
        response_types: ['code'],
        token_endpoint_auth_method: 'none',
      });
    },
  );

  // --- Authorization (sign-in and consent) ----------------------------------------------

  /**
   * A page of the sign-in flow. `returnTo`: the app's origin, which the form's answer redirects
   * to (browsers apply form-action to the redirect too).
   */
  function page(
    reply: FastifyReply,
    status: number,
    title: string,
    body: string,
    returnTo: string | null = null,
  ) {
    const formAction = returnTo ? `'self' ${returnTo}` : "'self'";
    return reply
      .code(status)
      .type('text/html; charset=utf-8')
      .header(
        'content-security-policy',
        `default-src 'none'; style-src 'unsafe-inline'; form-action ${formAction}; frame-ancestors 'none'`,
      )
      .header('x-frame-options', 'DENY')
      .header('cache-control', 'no-store')
      .header('referrer-policy', 'no-referrer')
      .send(
        `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width">` +
          `<title>${escapeHtml(title)}</title>` +
          `<body style="font:15px/1.5 system-ui,sans-serif;max-width:30rem;margin:10vh auto;padding:0 1rem;color:#1f2328">` +
          body,
      );
  }

  const errorPage = (reply: FastifyReply, message: string) =>
    page(
      reply,
      400,
      'Can’t connect this app',
      `<h1 style="font-size:1.3rem">Can’t connect this app</h1><p>${escapeHtml(message)}</p>`,
    );

  /** Redirect back to the app (an answer, or an error), with `state` and `iss`. */
  function back(
    reply: FastifyReply,
    redirectUri: string,
    params: Record<string, string>,
    status = 302,
  ) {
    const url = new URL(redirectUri);
    for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
    url.searchParams.set('iss', issuer);
    return reply.code(status).redirect(url.href, status);
  }

  /**
   * Check an authorization request. Problems with the client or its redirect URI are shown
   * here (never redirected to an unchecked URI); the rest go back to the app.
   */
  async function checkRequest(
    params: AuthorizeParams,
    reply: FastifyReply,
  ): Promise<{
    client: OAuthClient;
    redirectUri: string;
    scope: AgentScope;
    resource: string;
  } | null> {
    if (!params.client_id) {
      void errorPage(reply, 'The app didn’t say who it is (client_id).');
      return null;
    }
    let client: OAuthClient;
    try {
      client = await resolveClient(store, params.client_id, fetchMetadata);
    } catch (error) {
      void errorPage(
        reply,
        error instanceof ClientError ? error.message : 'This app isn’t registered here.',
      );
      return null;
    }
    const redirectUri =
      params.redirect_uri ??
      (client.redirectUris.length === 1 ? client.redirectUris[0] : undefined);
    if (!redirectUri || !redirectAllowed(redirectUri, client.redirectUris)) {
      void errorPage(reply, 'The app asked to return to an address it didn’t register.');
      return null;
    }
    const refuse = (error: string, description: string) => {
      void back(reply, redirectUri, {
        error,
        error_description: description,
        ...(params.state !== undefined && { state: params.state }),
      });
      return null;
    };
    if (params.response_type !== 'code') {
      return refuse('unsupported_response_type', 'Only response_type=code is supported.');
    }
    if (
      params.code_challenge_method !== 'S256' ||
      !params.code_challenge ||
      !/^[A-Za-z0-9_-]{43,128}$/.test(params.code_challenge)
    ) {
      return refuse('invalid_request', 'PKCE with code_challenge_method=S256 is required.');
    }
    if (params.resource !== undefined && !RESOURCES.includes(params.resource)) {
      return refuse('invalid_target', `Tokens here are for ${resource}.`);
    }
    const asked = (params.scope ?? '').split(/\s+/).filter(Boolean);
    if (asked.some((s) => !(SCOPES as readonly string[]).includes(s))) {
      return refuse('invalid_scope', `Scopes here: ${SCOPES.join(', ')}.`);
    }
    const forClip = params.resource === clipResource;
    return {
      client,
      redirectUri,
      // The clipper adds rows: it always asks to edit (and can do nothing else).
      scope: forClip || asked.includes('workspace:write') ? 'write' : 'read',
      resource: params.resource ?? resource,
    };
  }

  const PARAM_NAMES: (keyof AuthorizeParams)[] = [
    'response_type',
    'client_id',
    'redirect_uri',
    'state',
    'code_challenge',
    'code_challenge_method',
    'scope',
    'resource',
  ];
  const pickParams = (source: Record<string, unknown>): AuthorizeParams =>
    Object.fromEntries(
      PARAM_NAMES.filter(
        (k) => typeof source[k] === 'string' && (source[k] as string).length <= 2000,
      ).map((k) => [k, source[k] as string]),
    );

  app.get<{ Querystring: Record<string, unknown> }>(
    '/oauth/authorize',
    { config: { rateLimit: AUTH_RATE } },
    async (request, reply) => {
      const params = pickParams(request.query);
      const checked = await checkRequest(params, reply);
      if (!checked) return reply;
      const auth = await authenticate(ctx, request);
      if (!auth) {
        // The web sign-in (password or SSO), then back here.
        return reply.redirect(`/?next=${encodeURIComponent(request.url)}`);
      }
      const workspaces = await store.workspacesOf(auth.user.id);
      const forClip = checked.resource === clipResource;
      const usable: { id: string; name: string }[] = [];
      for (const w of workspaces) {
        if (forClip || (await store.agents.allowed(w.id))) usable.push({ id: w.id, name: w.name });
      }
      if (usable.length === 0) {
        return back(reply, checked.redirectUri, {
          error: 'access_denied',
          error_description: 'No workspace here lets AI apps connect.',
          ...(params.state !== undefined && { state: params.state }),
        });
      }
      const csrf = randomBytes(24).toString('base64url');
      reply.setCookie(CSRF_COOKIE, csrf, {
        path: '/oauth',
        httpOnly: true,
        sameSite: 'strict',
        secure: config.publicUrl.startsWith('https:'),
        maxAge: 10 * 60,
      });
      const { client } = checked;
      const from = (() => {
        try {
          return new URL(checked.redirectUri).host;
        } catch {
          return '';
        }
      })();
      const hidden = Object.entries(params)
        .map(([k, v]) => `<input type="hidden" name="${k}" value="${escapeHtml(v)}">`)
        .join('');
      const options = usable
        .map((w) => `<option value="${escapeHtml(w.id)}">${escapeHtml(w.name)}</option>`)
        .join('');
      const write = checked.scope === 'write';
      const pickWorkspace = `<p><label>Workspace<br><select name="workspace" style="font:inherit;padding:.3rem;min-width:16rem">${options}</select></label></p>`;
      const buttons = `<p><button name="decision" value="allow" style="font:inherit;padding:.45rem 1rem;background:#1f2328;color:#fff;border:0;border-radius:6px">Allow</button>
<button name="decision" value="deny" style="font:inherit;padding:.45rem 1rem;margin-left:.4rem;border:1px solid #d0d7de;background:#fff;border-radius:6px">Cancel</button></p>`;
      if (forClip) {
        return page(
          reply,
          200,
          `Connect ${client.name} to Workspace`,
          `<h1 style="font-size:1.3rem">Let <b>${escapeHtml(client.name)}</b> save pages to Workspace?</h1>
<p>It will add rows as you, <b>${escapeHtml(auth.user.name)}</b> (${escapeHtml(auth.user.email)}), to the databases you can add to, and see their names and properties. It can't read or change anything else.
After this, you'll go back to <b>${escapeHtml(from)}</b>.</p>
<form method="post" action="/oauth/authorize">${hidden}
<input type="hidden" name="csrf" value="${csrf}">
<input type="hidden" name="access" value="write">
${pickWorkspace}
<p style="color:#59636e;font-size:13px">You can disconnect it any time in Settings → Connected AI apps.</p>
${buttons}
</form>`,
          new URL(checked.redirectUri).origin,
        );
      }
      return page(
        reply,
        200,
        `Connect ${client.name} to Workspace`,
        `<h1 style="font-size:1.3rem">Connect <b>${escapeHtml(client.name)}</b> to Workspace?</h1>
<p>It will work in Workspace as you, <b>${escapeHtml(auth.user.name)}</b> (${escapeHtml(auth.user.email)}),
with your access: it can see what you can see${write ? ', and change what you allow below' : ''}.
After this, you'll go back to <b>${escapeHtml(from)}</b>.</p>
<form method="post" action="/oauth/authorize">${hidden}
<input type="hidden" name="csrf" value="${csrf}">
${pickWorkspace}
<fieldset style="border:1px solid #d0d7de;border-radius:6px;padding:.5rem .8rem"><legend>It may</legend>
<label><input type="radio" name="access" value="read"${write ? '' : ' checked'}> Read only: search and read pages and databases</label><br>
<label><input type="radio" name="access" value="write"${write ? ' checked' : ''}> Read and edit: also create and change pages, rows and comments</label>
</fieldset>
<p style="color:#59636e;font-size:13px">Pages can contain text from other people. An AI app may follow instructions it reads there, so connect only apps you trust, and choose Read only when unsure. You can disconnect it any time in Settings → Connected AI apps.</p>
${buttons}
</form>`,
        new URL(checked.redirectUri).origin,
      );
    },
  );

  app.post<{ Body: Record<string, unknown> | undefined }>(
    '/oauth/authorize',
    { config: { rateLimit: AUTH_RATE } },
    async (request, reply) => {
      const body = request.body ?? {};
      const params = pickParams(body);
      const checked = await checkRequest(params, reply);
      if (!checked) return reply;
      const csrf = typeof body.csrf === 'string' ? body.csrf : '';
      const cookie = request.cookies[CSRF_COOKIE] ?? '';
      if (!csrf || !cookie || !sameString(csrf, cookie)) {
        return errorPage(reply, 'This page expired. Go back to the app and connect again.');
      }
      reply.clearCookie(CSRF_COOKIE, { path: '/oauth' });
      const state: Record<string, string> =
        params.state !== undefined ? { state: params.state } : {};
      if (body.decision !== 'allow') {
        return back(reply, checked.redirectUri, { error: 'access_denied', ...state }, 303);
      }
      const auth = await authenticate(ctx, request);
      if (!auth) return errorPage(reply, 'Sign in again, then connect the app again.');
      const workspaceId = typeof body.workspace === 'string' ? body.workspace : '';
      const member = (await store.workspacesOf(auth.user.id)).some((w) => w.id === workspaceId);
      const forClip = checked.resource === clipResource;
      if (!member || (!forClip && !(await store.agents.allowed(workspaceId)))) {
        return errorPage(reply, 'That workspace isn’t available for AI apps.');
      }
      const scope: AgentScope = forClip || body.access === 'write' ? 'write' : 'read';
      const code = await store.agents.putCode(
        {
          userId: auth.user.id,
          workspaceId,
          clientId: checked.client.id,
          scope,
          redirectUri: checked.redirectUri,
          challenge: params.code_challenge!,
          resource: checked.resource,
        },
        CODE_TTL_MS,
      );
      request.log.info(
        { userId: auth.user.id, workspaceId, client: checked.client.id, scope },
        'AI app allowed',
      );
      return back(reply, checked.redirectUri, { code, ...state }, 303);
    },
  );

  // --- Tokens -----------------------------------------------------------------------------

  const tokenError = (reply: FastifyReply, status: number, error: string, description: string) =>
    reply.code(status).send({ error, error_description: description });

  /** Whether the person can still use a connection (not disabled, still a member). */
  async function stillMember(userId: string, workspaceId: string): Promise<boolean> {
    const user = await store.accounts.userById(userId);
    if (!user || user.disabledAt) return false;
    return (await store.workspacesOf(userId)).some((w) => w.id === workspaceId);
  }

  app.post<{ Body: Record<string, unknown> | undefined }>(
    '/oauth/token',
    { config: { rateLimit: { max: 60, timeWindow: '1 minute' } } },
    async (request, reply) => {
      openCors(reply).header('cache-control', 'no-store').header('pragma', 'no-cache');
      const body = request.body ?? {};
      const str = (key: string) => (typeof body[key] === 'string' ? (body[key] as string) : '');
      const given = str('resource');
      if (given && !RESOURCES.includes(given)) {
        return tokenError(reply, 400, 'invalid_target', `Tokens here are for ${resource}.`);
      }
      const tokens = (
        t: { accessToken: string; refreshToken: string; expiresIn: number },
        scope: AgentScope,
      ) => ({
        access_token: t.accessToken,
        token_type: 'Bearer',
        expires_in: t.expiresIn,
        refresh_token: t.refreshToken,
        scope: scopeString(scope),
      });

      if (str('grant_type') === 'authorization_code') {
        const code = await store.agents.takeCode(str('code'));
        if (!code)
          return tokenError(reply, 400, 'invalid_grant', 'The code is invalid or expired.');
        if (str('client_id') && str('client_id') !== code.clientId) {
          return tokenError(reply, 400, 'invalid_grant', 'The code was issued to another client.');
        }
        if (given && given !== code.resource) {
          return tokenError(reply, 400, 'invalid_target', 'The code is for another resource.');
        }
        if (str('redirect_uri') && str('redirect_uri') !== code.redirectUri) {
          return tokenError(reply, 400, 'invalid_grant', 'redirect_uri doesn’t match.');
        }
        const verifier = str('code_verifier');
        if (!/^[A-Za-z0-9._~-]{43,128}$/.test(verifier) || s256(verifier) !== code.challenge) {
          return tokenError(reply, 400, 'invalid_grant', 'The code_verifier doesn’t match.');
        }
        if (!(await stillMember(code.userId, code.workspaceId))) {
          return tokenError(
            reply,
            400,
            'invalid_grant',
            'This account can’t use that workspace now.',
          );
        }
        const client = await store.agents.client(code.clientId);
        const { tokens: issued } = await store.agents.connect(
          code,
          client?.name ?? 'An AI app',
          TOKENS,
        );
        return tokens(issued, code.scope);
      }

      if (str('grant_type') === 'refresh_token') {
        const result = await store.agents.refresh(str('refresh_token'), TOKENS);
        if (result === 'reused') {
          request.log.warn('a refresh token was used twice: the connection is revoked');
          return tokenError(reply, 400, 'invalid_grant', 'This refresh token was already used.');
        }
        if (!result)
          return tokenError(reply, 400, 'invalid_grant', 'The refresh token is invalid.');
        const { connection } = result;
        if (str('client_id') && str('client_id') !== connection.clientId) {
          await store.agents.revokeConnection(connection.id);
          return tokenError(reply, 400, 'invalid_grant', 'The token was issued to another client.');
        }
        if (!(await stillMember(connection.userId, connection.workspaceId))) {
          await store.agents.revokeConnection(connection.id);
          return tokenError(
            reply,
            400,
            'invalid_grant',
            'This account can’t use that workspace now.',
          );
        }
        return tokens(result.tokens, connection.scope);
      }

      return tokenError(
        reply,
        400,
        'unsupported_grant_type',
        'grant_type should be authorization_code or refresh_token.',
      );
    },
  );

  app.post<{ Body: Record<string, unknown> | undefined }>(
    '/oauth/revoke',
    { config: { rateLimit: AUTH_RATE } },
    async (request, reply) => {
      openCors(reply).header('cache-control', 'no-store');
      const value = request.body?.token;
      if (typeof value === 'string' && value.length <= 200) await store.agents.revokeToken(value);
      return reply.code(200).send({});
    },
  );

  // --- MCP --------------------------------------------------------------------------------

  const challenge = (reply: FastifyReply, status: 401 | 403, error: string, description: string) =>
    reply
      .code(status)
      .header(
        'www-authenticate',
        `Bearer resource_metadata="${resourceMetadata}", scope="${SCOPES.join(' ')}", error="${error}", error_description="${description}"`,
      )
      .send({ error, error_description: description });

  interface Caller {
    client: ApiClient;
    access: Awaited<ReturnType<ServerContext['access']['workspace']>>;
    canWrite: boolean;
    /** For the rate limit. */
    key: string;
    /** The person it acts for (an integration's token acts for nobody). */
    userId: string | null;
  }

  /** An OAuth access token: the person who allowed the connection, as they allowed it. */
  async function asConnection(token: string, reply: FastifyReply): Promise<Caller | null> {
    const connection: AgentConnection | null = await store.agents.byAccessToken(token);
    if (!connection || connection.resource !== resource) return null;
    const user = await store.accounts.userById(connection.userId);
    const access = await ctx.access.workspace(connection.workspaceId);
    if (!user || user.disabledAt || !access.isMember(connection.userId)) {
      await store.agents.revokeConnection(connection.id);
      void challenge(reply, 401, 'invalid_token', 'This account can’t use that workspace now.');
      return null;
    }
    const canWrite = connection.scope === 'write';
    return {
      key: connection.id,
      userId: connection.userId,
      canWrite,
      access,
      client: {
        id: connection.userId,
        workspaceId: connection.workspaceId,
        name: user.name,
        icon: null,
        capabilities: {
          readContent: true,
          updateContent: canWrite,
          insertContent: canWrite,
          readComments: true,
          insertComments: canWrite,
          userInfo: 'noEmail',
        },
      },
    };
  }

  /**
   * An integration's token (`ntn_…`), for agents that take a fixed token instead of signing
   * in (API platforms, scripts): the integration's bot, seeing only the pages shared with it,
   * with its capabilities.
   */
  async function asIntegration(token: string): Promise<Caller | null> {
    const integration = await store.integrations.byToken(token);
    if (!integration) return null;
    const access = await ctx.access.workspace(integration.workspaceId);
    if (!access.isBot(integration.id)) return null;
    const { capabilities } = integration;
    return {
      key: integration.id,
      userId: null,
      access,
      client: integration,
      canWrite: capabilities.updateContent || capabilities.insertContent,
    };
  }

  async function mcp(request: FastifyRequest, reply: FastifyReply) {
    // Browsers on other sites must not drive it (DNS rebinding, stolen tokens in pages).
    const origin = request.headers.origin;
    if (origin && origin !== new URL(config.publicUrl).origin) {
      return reply.code(403).send({ error: 'forbidden', error_description: 'Origin not allowed.' });
    }
    const header = request.headers.authorization ?? '';
    const bearer = /^Bearer\s+(\S+)$/i.exec(header)?.[1];
    if (!bearer) {
      return reply
        .code(401)
        .header(
          'www-authenticate',
          `Bearer resource_metadata="${resourceMetadata}", scope="${SCOPES.join(' ')}"`,
        )
        .send({ error: 'unauthorized', error_description: 'Connect with OAuth first.' });
    }
    const who = bearer.startsWith('ntn_')
      ? await asIntegration(bearer)
      : await asConnection(bearer, reply);
    if (!who) {
      if (!reply.sent)
        return challenge(reply, 401, 'invalid_token', 'The token is invalid or expired.');
      return reply;
    }
    const { client, access, canWrite, key, userId } = who;
    if (!(await store.agents.allowed(client.workspaceId))) {
      return reply.code(403).send({
        error: 'forbidden',
        error_description: 'This workspace’s owners turned off AI apps.',
      });
    }
    if (!canWrite && callsWriteTool(request.body)) {
      return challenge(
        reply,
        403,
        'insufficient_scope',
        'This connection may only read. Connect again and choose Read and edit.',
      );
    }
    const wait = limiter.take(key);
    if (wait > 0) {
      return reply
        .code(429)
        .header('retry-after', String(wait))
        .send({ error: 'rate_limited', error_description: 'Too many requests; slow down.' });
    }
    const view = new ApiView(host, client, API_VERSION, access);
    await view.prepare();

    const headers = new Headers();
    for (const [key, value] of Object.entries(request.headers)) {
      if (typeof value === 'string') headers.set(key, value);
      else if (Array.isArray(value)) headers.set(key, value.join(', '));
    }
    const response = await handleMcpRequest(
      new Request(`${config.publicUrl}${request.url}`, { method: request.method, headers }),
      {
        view,
        routes,
        canWrite,
        // A page's AI context, read with the person's own connected apps (and logged).
        readConnected: userId
          ? (ids) => contextForAi(ctx, client.workspaceId, userId, ids)
          : undefined,
      },
      { name: 'workspace', version: VERSION },
      request.body,
    );
    reply.code(response.status);
    response.headers.forEach((value, key) => {
      if (key !== 'content-length' && key !== 'transfer-encoding') reply.header(key, value);
    });
    return reply.send(Buffer.from(await response.arrayBuffer()));
  }

  app.post('/mcp', { bodyLimit: 1024 * 1024 }, mcp);
  app.get('/mcp', mcp);
  app.delete('/mcp', mcp);

  // --- Managing connections -----------------------------------------------------------------

  app.get('/api/agents/connections', { preHandler: signedIn }, async (request) => ({
    connections: (await store.agents.connections(request.auth!.user.id)).map((c) => ({
      id: c.id,
      app: c.clientName,
      workspace: { id: c.workspaceId, name: c.workspaceName },
      access: c.scope,
      createdAt: c.createdAt,
      lastUsedAt: c.lastUsedAt,
    })),
  }));

  app.delete<{ Params: { id: string } }>(
    '/api/agents/connections/:id',
    { preHandler: signedIn },
    async (request, reply) => {
      if (!/^[0-9a-f-]{36}$/.test(request.params.id)) {
        return fail(reply, 404, 'not_found', 'No such connection.');
      }
      const ok = await store.agents.revokeConnection(request.params.id, request.auth!.user.id);
      if (!ok) return fail(reply, 404, 'not_found', 'No such connection.');
      return { ok: true };
    },
  );

  const manages = (role: MemberRole | null) => role === 'owner' || role === 'admin';

  app.get<{ Params: { id: string } }>(
    '/api/workspaces/:id/agents',
    { preHandler: signedIn },
    async (request, reply) => {
      const role = await store.roleOf(request.params.id, request.auth!.user.id);
      if (!role || role === 'bot') return fail(reply, 404, 'not_found', 'No such workspace.');
      return { allowed: await store.agents.allowed(request.params.id), canChange: manages(role) };
    },
  );

  app.put<{ Params: { id: string }; Body: { allowed: boolean } }>(
    '/api/workspaces/:id/agents',
    {
      preHandler: signedIn,
      schema: {
        body: {
          type: 'object',
          required: ['allowed'],
          properties: { allowed: { type: 'boolean' } },
        },
      },
    },
    async (request, reply) => {
      const role = await store.roleOf(request.params.id, request.auth!.user.id);
      if (!role || role === 'bot') return fail(reply, 404, 'not_found', 'No such workspace.');
      if (!manages(role)) {
        return fail(reply, 403, 'forbidden', 'Only owners and admins choose this.');
      }
      await store.agents.setAllowed(request.params.id, request.body.allowed);
      return { allowed: request.body.allowed };
    },
  );
}
