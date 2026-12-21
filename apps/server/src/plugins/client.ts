/**
 * Connecting to integrations (plugins): an MCP client (Streamable HTTP) over the guarded
 * fetch, as one person: with their own token in a header, or their own OAuth sign-in (the
 * MCP authorization spec: discovery, registration or a client already known, PKCE,
 * refresh). Each person's sign-in lives in their connection's sealed secret; the OAuth
 * client is the plugin's (one its admins registered with the app, or one Workspace
 * registered itself, shared). A sign-in comes back to `/api/plugins/oauth/callback`.
 */
import { randomBytes } from 'node:crypto';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import {
  auth,
  UnauthorizedError,
  type OAuthClientProvider,
  type OAuthDiscoveryState,
} from '@modelcontextprotocol/sdk/client/auth.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import type {
  OAuthClientInformationMixed,
  OAuthClientMetadata,
  OAuthTokens,
} from '@modelcontextprotocol/sdk/shared/auth.js';
import { catalogApp, identityFrom, type BuiltinProvider } from '@workspace/core';
import {
  AccountTakenError,
  type AccountIdentity,
  type Plugin,
  type PluginStatus,
  type PluginTool,
} from '@workspace/storage-remote';
import type { ServerContext } from '../context';
import { audit } from '../connected/audit';
import {
  BuiltinError,
  PROVIDER_NAMES,
  authorizationUrl as builtinAuthorizationUrl,
  builtinClient,
  exchangeCode,
  identityOf,
  newState,
  pkcePair,
  refreshBuiltin,
  revokeBuiltin,
  type BuiltinTokens,
} from '../connected/builtin';
import { graphClient, type Graph } from '../native/graph';
import { microsoftServer } from '../native/microsoft';
import { VERSION } from '../version';
import { guardedFetch, netErrorMessage, type GuardedFetch } from './net';
import { seal, unseal } from './secrets';

/** What a person's connection secret holds. */
export interface PluginSecret {
  /** `header` sign-in: the header's value (their token). */
  header?: string;
  oauth?: {
    /** The client this person signed in with (kept so a shared one changing can't break it). */
    client?: OAuthClientInformationMixed;
    tokens?: OAuthTokens;
    verifier?: string;
    discovery?: OAuthDiscoveryState;
  };
  /**
   * A sign-in with the server's built-in client for the app's provider (Google, Microsoft,
   * GitHub): its tokens, and while it's in progress its PKCE verifier and where it comes back.
   */
  direct?: {
    provider: BuiltinProvider;
    tokens?: BuiltinTokens;
    verifier?: string;
    redirect?: string;
  };
}

/** What revoking a connection at the app managed. */
export type RevokeOutcome = 'revoked' | 'unsupported' | 'failed' | 'none';

/** A plugin's OAuth client: its admins' (`supplied`), or one Workspace registered. */
export interface PluginOauthClient {
  client: OAuthClientInformationMixed;
  supplied: boolean;
}

/** A tool's answer, as text (and its structured result, when it gave one). */
export interface ToolAnswer {
  isError: boolean;
  text: string;
  structured: unknown;
}

export class PluginError extends Error {
  constructor(
    message: string,
    readonly code: 'needs_auth' | 'failing' | 'not_found' | 'refused' | 'needs_loopback',
  ) {
    super(message);
  }
}

/** What to do when a person has no connection (or it stopped working). */
export const connectHint = (name: string, again = false) =>
  `Connect your ${name} account${again ? ' again' : ''} in Settings → Integrations`;

const MAX_TOOLS = 200;
const MAX_TEXT = 100_000;
export const CALLBACK_PATH = '/api/plugins/oauth/callback';

/** Header names a plugin's header sign-in may not use. */
const RESERVED_HEADERS = new Set([
  'host',
  'content-length',
  'content-type',
  'transfer-encoding',
  'connection',
  'accept',
  'mcp-session-id',
  'mcp-protocol-version',
  'last-event-id',
]);

export const headerNameProblem = (name: string): string | null =>
  !/^[A-Za-z0-9-]{1,64}$/.test(name) || RESERVED_HEADERS.has(name.toLowerCase())
    ? 'Choose another header name'
    : null;

function toTools(tools: Awaited<ReturnType<Client['listTools']>>['tools']): PluginTool[] {
  return tools.slice(0, MAX_TOOLS).map((t) => ({
    name: t.name,
    title: (t.title ?? t.annotations?.title ?? null)?.slice(0, 200) ?? null,
    description: (t.description ?? '').slice(0, 2000),
    inputSchema: (t.inputSchema ?? { type: 'object' }) as Record<string, unknown>,
    readOnly: t.annotations?.readOnlyHint === true,
  }));
}

/** A tool's content as text: its text parts; other kinds named. */
export function answerText(content: unknown): string {
  if (!Array.isArray(content)) return '';
  const parts = content.map((part: { type?: string; text?: string; uri?: string }) => {
    if (part?.type === 'text') return String(part.text ?? '');
    if (part?.type === 'resource_link') return String(part.uri ?? '');
    if (part?.type === 'resource') {
      const r = (part as { resource?: { text?: string; uri?: string } }).resource;
      return String(r?.text ?? r?.uri ?? '');
    }
    return `[${part?.type ?? 'content'}]`;
  });
  return parts.join('\n\n').slice(0, MAX_TEXT);
}

/** The OAuth client the server is to a plugin, for one person (their connection's secret). */
class StoredProvider implements OAuthClientProvider {
  /** Where `auth()` sent the person to sign in (a sign-in being started). */
  authorizationUrl: URL | null = null;

  constructor(
    private readonly redirect: string,
    private readonly publicUrl: string,
    private secret: PluginSecret,
    private readonly persist: (secret: PluginSecret) => Promise<void>,
    private shared: PluginOauthClient | null,
    private readonly persistShared: (client: PluginOauthClient | null) => Promise<void>,
    private readonly signInState: string | null = null,
  ) {}

  private get oauth() {
    return (this.secret.oauth ??= {});
  }

  private async save(change: (o: NonNullable<PluginSecret['oauth']>) => void) {
    change(this.oauth);
    await this.persist(this.secret);
  }

  get redirectUrl() {
    return this.redirect;
  }

  get clientMetadata(): OAuthClientMetadata {
    return {
      client_name: 'Workspace',
      client_uri: this.publicUrl,
      redirect_uris: [this.redirect],
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
    };
  }

  state() {
    // Only a sign-in someone started has one; elsewhere a redirect isn't followed anyway.
    return this.signInState ?? randomBytes(16).toString('base64url');
  }

  clientInformation() {
    // Its admins' client first; else the one this person signed in with; else the shared one.
    if (this.shared?.supplied) return this.shared.client;
    return this.oauth.client ?? this.shared?.client;
  }

  async saveClientInformation(info: OAuthClientInformationMixed) {
    await this.save((o) => {
      o.client = info;
    });
    // Registered once for the workspace: the next person to connect uses it too.
    if (!this.shared) {
      this.shared = { client: info, supplied: false };
      await this.persistShared(this.shared);
    }
  }

  tokens() {
    return this.oauth.tokens;
  }

  saveTokens(tokens: OAuthTokens) {
    return this.save((o) => {
      o.tokens = tokens;
    });
  }

  redirectToAuthorization(url: URL) {
    this.authorizationUrl = url;
  }

  saveCodeVerifier(verifier: string) {
    return this.save((o) => {
      o.verifier = verifier;
    });
  }

  codeVerifier() {
    const verifier = this.oauth.verifier;
    if (!verifier) throw new Error('No sign-in was started');
    return verifier;
  }

  saveDiscoveryState(state: OAuthDiscoveryState) {
    return this.save((o) => {
      o.discovery = state;
    });
  }

  discoveryState() {
    return this.oauth.discovery;
  }

  async invalidateCredentials(scope: 'all' | 'client' | 'tokens' | 'verifier' | 'discovery') {
    if ((scope === 'all' || scope === 'client') && this.shared && !this.shared.supplied) {
      this.shared = null;
      await this.persistShared(null);
    }
    return this.save((o) => {
      if (scope === 'all' || scope === 'client') delete o.client;
      if (scope === 'all' || scope === 'tokens') delete o.tokens;
      if (scope === 'all' || scope === 'verifier') delete o.verifier;
      if (scope === 'all' || scope === 'discovery') delete o.discovery;
    });
  }
}

export class PluginClients {
  private readonly fetch: GuardedFetch;
  readonly redirectUrl: string;

  constructor(private readonly ctx: Pick<ServerContext, 'config' | 'store'>) {
    this.fetch = guardedFetch(ctx.config.plugins);
    this.redirectUrl = `${ctx.config.publicUrl}${CALLBACK_PATH}`;
  }

  private get key() {
    return this.ctx.config.plugins.secretsKey;
  }

  /** Seal and keep a person's secret (their connection; made if it's new). */
  async saveConnection(pluginId: string, userId: string, secret: PluginSecret): Promise<void> {
    await this.ctx.store.plugins.saveConnection(pluginId, userId, seal(secret, this.key));
  }

  /** Seal and keep the plugin's OAuth client (null: none). */
  async saveOauthClient(
    workspaceId: string,
    id: string,
    client: PluginOauthClient | null,
  ): Promise<void> {
    await this.ctx.store.plugins.setOauthClient(
      workspaceId,
      id,
      client ? seal(client, this.key) : null,
    );
  }

  /** The plugin's OAuth client, unsealed (its secret never leaves the server). */
  async oauthClient(workspaceId: string, id: string): Promise<PluginOauthClient | null> {
    return unseal<PluginOauthClient>(
      await this.ctx.store.plugins.oauthClient(workspaceId, id),
      this.key,
    );
  }

  private async load(workspaceId: string, id: string, userId: string) {
    const plugin = await this.ctx.store.plugins.get(workspaceId, id);
    if (!plugin) throw new PluginError('No such integration', 'not_found');
    const found = await this.ctx.store.plugins.connection(id, userId);
    const secret = unseal<PluginSecret>(found?.secret ?? null, this.key) ?? {};
    return { plugin, secret, connected: Boolean(found?.secret) };
  }

  private async provider(
    plugin: Plugin,
    userId: string,
    secret: PluginSecret,
    state: string | null = null,
  ) {
    return new StoredProvider(
      this.redirectUrl,
      this.ctx.config.publicUrl,
      secret,
      (next) => this.saveConnection(plugin.id, userId, next),
      await this.oauthClient(plugin.workspaceId, plugin.id),
      (client) => this.saveOauthClient(plugin.workspaceId, plugin.id, client),
      state,
    );
  }

  /** How it went: the person's connection's, or (no sign-in) the plugin's. */
  private async note(plugin: Plugin, userId: string, status: PluginStatus, error: string | null) {
    if (status === 'needs_auth' && plugin.auth !== 'none') {
      await audit(this.ctx, { plugin, userId, action: 'needs_auth', detail: error });
    }
    if (plugin.auth === 'none') {
      await this.ctx.store.plugins.setStatus(plugin.workspaceId, plugin.id, status, error);
    } else {
      await this.ctx.store.plugins.setConnectionStatus(plugin.id, userId, status, error);
    }
  }

  /**
   * Connect as the person, do `work`, disconnect. Without a connection (for an app that
   * signs in), it says to connect; a sign-in that's needed (or failed) is noted.
   */
  private async session<T>(
    workspaceId: string,
    id: string,
    userId: string,
    work: (client: Client, plugin: Plugin) => Promise<T>,
  ): Promise<T> {
    const { plugin, secret, connected } = await this.load(workspaceId, id, userId);
    if (plugin.auth !== 'none' && !connected) {
      throw new PluginError(connectHint(plugin.name), 'needs_auth');
    }
    const direct = plugin.auth === 'oauth' && secret.direct?.tokens ? secret.direct : null;
    const bearer = direct ? await this.directToken(plugin, userId, secret) : null;
    const native = catalogApp(plugin.catalogKey)?.native;
    if (native) {
      // Microsoft 365: its tools are served here, over Graph with the person's token.
      if (!bearer) throw new PluginError(connectHint(plugin.name), 'needs_auth');
      const graph = graphClient(
        this.ctx.config.builtinOauth.endpoints.microsoft.api,
        bearer,
        this.fetch as typeof fetch,
      );
      const server = microsoftServer(native, graph);
      const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
      await server.connect(serverSide);
      try {
        return await this.run(plugin, userId, clientSide, work, graph);
      } finally {
        await server.close().catch(() => {});
      }
    }
    const transport = new StreamableHTTPClientTransport(new URL(plugin.url), {
      fetch: this.fetch,
      ...(bearer && { requestInit: { headers: { authorization: `Bearer ${bearer}` } } }),
      ...(plugin.auth === 'oauth' &&
        !direct && {
          authProvider: await this.provider(plugin, userId, secret),
        }),
      ...(plugin.auth === 'header' &&
        plugin.headerName &&
        secret.header && { requestInit: { headers: { [plugin.headerName]: secret.header } } }),
    });
    return this.run(plugin, userId, transport, work, null);
  }

  /** Connect over a transport, do `work`, disconnect; what went wrong is noted. */
  private async run<T>(
    plugin: Plugin,
    userId: string,
    transport: Transport,
    work: (client: Client, plugin: Plugin) => Promise<T>,
    graph: Graph | null,
  ): Promise<T> {
    const client = new Client({ name: 'workspace', version: VERSION });
    try {
      await client.connect(transport);
      const done = await work(client, plugin);
      if (graph?.unauthorized) throw new Error('401 Unauthorized');
      return done;
    } catch (error) {
      if (error instanceof PluginError) throw error;
      const unauthorized =
        graph?.unauthorized ||
        error instanceof UnauthorizedError ||
        /\b401\b|unauthorized/i.test(String(error));
      if (unauthorized) {
        await this.note(plugin, userId, 'needs_auth', 'Sign in again');
        throw new PluginError(connectHint(plugin.name, true), 'needs_auth');
      }
      const message = netErrorMessage(error).slice(0, 500);
      await this.note(plugin, userId, 'failing', message);
      throw new PluginError(`${plugin.name}: ${message}`, 'failing');
    } finally {
      await client.close().catch(() => {});
    }
  }

  /** Connect as the person and list its tools (kept with the plugin, for everyone). */
  async refresh(workspaceId: string, id: string, userId: string): Promise<PluginTool[]> {
    return this.session(workspaceId, id, userId, async (client, plugin) => {
      const found: PluginTool[] = [];
      let cursor: string | undefined;
      for (let page = 0; page < 10 && found.length < MAX_TOOLS; page++) {
        const result = await client.listTools(cursor ? { cursor } : undefined);
        found.push(...toTools(result.tools));
        cursor = result.nextCursor;
        if (!cursor) break;
      }
      const tools = found.slice(0, MAX_TOOLS);
      await this.ctx.store.plugins.setStatus(
        workspaceId,
        id,
        plugin.auth === 'none' ? 'connected' : null,
        null,
        tools,
      );
      if (plugin.auth !== 'none') {
        await this.ctx.store.plugins.setConnectionStatus(id, userId, 'connected', null);
      }
      return tools;
    });
  }

  /** Call a tool, as the person. */
  async call(
    workspaceId: string,
    id: string,
    userId: string,
    tool: string,
    args: Record<string, unknown>,
  ): Promise<ToolAnswer> {
    return this.session(workspaceId, id, userId, async (client) => {
      const result = await client.callTool({ name: tool, arguments: args });
      await this.ctx.store.plugins.touch(workspaceId, id, userId);
      return {
        isError: result.isError === true,
        text: answerText(result.content),
        structured: result.structuredContent ?? null,
      };
    });
  }

  /** Keep a person's token (an app that signs in with one), then list its tools. */
  async saveToken(
    workspaceId: string,
    id: string,
    userId: string,
    header: string,
  ): Promise<PluginTool[]> {
    await this.saveConnection(id, userId, { header });
    return this.refresh(workspaceId, id, userId);
  }

  /** A current access token from a built-in sign-in (refreshed, and kept, when it expired). */
  private async directToken(plugin: Plugin, userId: string, secret: PluginSecret) {
    const direct = secret.direct!;
    const tokens = direct.tokens!;
    if (tokens.expiresAt - 60_000 > Date.now()) return tokens.access;
    const client = builtinClient(this.ctx.config, direct.provider);
    if (!tokens.refresh || !client) {
      await this.note(plugin, userId, 'needs_auth', 'Sign in again');
      throw new PluginError(connectHint(plugin.name, true), 'needs_auth');
    }
    try {
      direct.tokens = await refreshBuiltin(
        this.ctx.config,
        direct.provider,
        client,
        tokens.refresh,
        this.fetch as typeof fetch,
      );
    } catch {
      await this.note(plugin, userId, 'needs_auth', 'Sign in again');
      throw new PluginError(connectHint(plugin.name, true), 'needs_auth');
    }
    await this.saveConnection(plugin.id, userId, secret);
    return direct.tokens.access;
  }

  /** Can this plugin sign in with the server's built-in client (it has one for its provider)? */
  builtinFor(plugin: Pick<Plugin, 'catalogKey' | 'auth'>): BuiltinProvider | null {
    const app = catalogApp(plugin.catalogKey);
    const provider = app?.builtin?.provider;
    if (!provider || !builtinClient(this.ctx.config, provider)) return null;
    // GitHub's token goes in a header; Drive's is an OAuth sign-in to its MCP server.
    return plugin.auth === 'oauth' || plugin.auth === 'header' ? provider : null;
  }

  /**
   * Start a sign-in with the built-in client: where to send the browser. It comes back to
   * `redirect` (the desktop app's loopback listener, or this server on loopback).
   */
  async startBuiltinSignIn(
    workspaceId: string,
    id: string,
    userId: string,
    redirect: string,
  ): Promise<{ authorizationUrl: string }> {
    const { plugin, secret } = await this.load(workspaceId, id, userId);
    const provider = this.builtinFor(plugin);
    const app = catalogApp(plugin.catalogKey);
    const client = provider && builtinClient(this.ctx.config, provider);
    if (!provider || !client || !app?.builtin) {
      throw new PluginError(`${plugin.name} has no built-in sign-in on this server`, 'failing');
    }
    const state = newState();
    const { verifier, challenge } = pkcePair();
    // Keep what they had until the new sign-in works; only the sign-in in progress is added.
    secret.direct = { ...secret.direct, provider, verifier, redirect };
    await this.saveConnection(id, userId, secret);
    await this.ctx.store.plugins.startSignIn(id, userId, state);
    return {
      authorizationUrl: builtinAuthorizationUrl(this.ctx.config, provider, {
        clientId: client.clientId,
        redirectUri: redirect,
        state,
        challenge,
        scopes: app.builtin.scopes,
      }),
    };
  }

  /** Refuse a sign-in: its tokens aren't kept, and why is shown and logged. */
  private async refuse(plugin: Plugin, userId: string, message: string, account: string | null) {
    await this.ctx.store.plugins.saveConnection(plugin.id, userId, null);
    await this.ctx.store.plugins.setConnectionStatus(plugin.id, userId, 'needs_auth', message);
    await audit(this.ctx, {
      plugin,
      userId,
      account,
      action: 'refused',
      detail: message,
    });
    throw new PluginError(message, 'refused');
  }

  /** Check who signed in, then keep it: refused if unverified, or someone else's already. */
  private async keepIdentity(plugin: Plugin, userId: string, identity: AccountIdentity) {
    if (identity.email && identity.emailVerified === false) {
      await this.refuse(
        plugin,
        userId,
        `${plugin.name} says ${identity.email} isn’t verified. Verify it there, then connect again.`,
        identity.email,
      );
    }
    if (identity.providerAccountId) {
      const holder = await this.ctx.store.plugins.accountHolder(
        plugin.id,
        identity.providerAccountId,
      );
      if (holder && holder !== userId) {
        await this.refuse(
          plugin,
          userId,
          `That ${plugin.name} account is already connected by someone else in this workspace.`,
          identity.email,
        );
      }
    }
    try {
      await this.ctx.store.plugins.setIdentity(plugin.id, userId, identity);
    } catch (error) {
      if (!(error instanceof AccountTakenError)) throw error;
      await this.refuse(plugin, userId, error.message, identity.email);
    }
  }

  /** Finish a built-in sign-in: swap the code, check who it is, keep the tokens. */
  private async finishBuiltin(plugin: Plugin, userId: string, secret: PluginSecret, code: string) {
    const direct = secret.direct!;
    const client = builtinClient(this.ctx.config, direct.provider);
    if (!client || !direct.verifier || !direct.redirect) {
      throw new PluginError('This sign-in expired. Start it again.', 'not_found');
    }
    const fetchFn = this.fetch as typeof fetch;
    let identity: AccountIdentity;
    let tokens: BuiltinTokens;
    try {
      const swapped = await exchangeCode(
        this.ctx.config,
        direct.provider,
        client,
        { code, verifier: direct.verifier, redirectUri: direct.redirect },
        fetchFn,
      );
      tokens = swapped.tokens;
      const who = await identityOf(
        this.ctx.config,
        direct.provider,
        client,
        tokens,
        swapped.idToken,
        fetchFn,
      );
      identity = {
        providerAccountId: who.accountId,
        email: who.email,
        emailVerified: who.emailVerified,
        source: direct.provider,
      };
    } catch (error) {
      const message =
        error instanceof BuiltinError ? error.message : netErrorMessage(error).slice(0, 300);
      await this.note(plugin, userId, 'needs_auth', message);
      throw new PluginError(`Couldn’t sign in to ${plugin.name}: ${message}`, 'needs_auth');
    }
    await this.keepIdentity(plugin, userId, identity);
    const next: PluginSecret = {
      direct: { provider: direct.provider, tokens },
      // GitHub's MCP server takes the token in its Authorization header.
      ...(plugin.auth === 'header' && { header: `Bearer ${tokens.access}` }),
    };
    await this.saveConnection(plugin.id, userId, next);
    await this.refresh(plugin.workspaceId, plugin.id, userId);
    await audit(this.ctx, {
      plugin,
      userId,
      account: identity.email,
      action: 'connected',
      detail: `Signed in with ${PROVIDER_NAMES[direct.provider]}`,
    });
  }

  /**
   * After an app's own sign-in (or a token): who the account is, read with the app's
   * "who am I" tool when it lists one. An app that shares no email is kept by its id alone.
   */
  async readIdentity(workspaceId: string, id: string, userId: string): Promise<void> {
    const plugin = await this.ctx.store.plugins.get(workspaceId, id);
    if (!plugin || plugin.auth === 'none') return;
    const app = catalogApp(plugin.catalogKey);
    const tool = app?.identity?.find((r) =>
      plugin.tools.some(
        (t) => t.name === r.tool && t.readOnly && !plugin.disabledTools.includes(t.name),
      ),
    );
    if (!tool) return;
    let found: ReturnType<typeof identityFrom> = null;
    try {
      const answer = await this.call(workspaceId, id, userId, tool.tool, tool.args);
      found = answer.isError ? null : identityFrom(answer.structured, answer.text);
    } catch (error) {
      if (!(error instanceof PluginError)) throw error;
    }
    if (!found) return;
    await this.keepIdentity(plugin, userId, {
      providerAccountId: found.accountId,
      email: found.email,
      emailVerified: found.emailVerified,
      source: 'app',
    });
  }

  /**
   * Disconnect & revoke: tell the app to forget the sign-in where it can (Google, GitHub,
   * apps whose sign-in has a revocation endpoint), then forget it here.
   */
  async revoke(workspaceId: string, id: string, userId: string): Promise<RevokeOutcome> {
    const { plugin, secret } = await this.load(workspaceId, id, userId);
    const fetchFn = this.fetch as typeof fetch;
    if (secret.direct?.tokens) {
      const client = builtinClient(this.ctx.config, secret.direct.provider);
      if (!client || secret.direct.provider === 'microsoft') return 'unsupported';
      const done = await revokeBuiltin(
        this.ctx.config,
        secret.direct.provider,
        client,
        secret.direct.tokens,
        fetchFn,
      );
      return done
        ? 'revoked'
        : secret.direct.provider === 'github' && !client.clientSecret
          ? 'unsupported'
          : 'failed';
    }
    const tokens = secret.oauth?.tokens;
    // RFC 7009, when the app's authorization server lists one (OAuth metadata, RFC 8414).
    const metadata = secret.oauth?.discovery?.authorizationServerMetadata as
      { revocation_endpoint?: unknown } | undefined;
    const endpoint =
      typeof metadata?.revocation_endpoint === 'string' &&
      /^https?:\/\//.test(metadata.revocation_endpoint)
        ? metadata.revocation_endpoint
        : null;
    if (plugin.auth === 'oauth' && tokens) {
      if (!endpoint) return 'unsupported';
      const client = secret.oauth?.client ?? (await this.oauthClient(workspaceId, id))?.client;
      try {
        const body = new URLSearchParams({
          token: tokens.refresh_token ?? tokens.access_token,
          token_type_hint: tokens.refresh_token ? 'refresh_token' : 'access_token',
          ...(client?.client_id && { client_id: client.client_id }),
          ...(client && 'client_secret' in client && client.client_secret
            ? { client_secret: client.client_secret }
            : {}),
        });
        const res = await fetchFn(endpoint, {
          method: 'POST',
          headers: { 'content-type': 'application/x-www-form-urlencoded' },
          body,
          signal: AbortSignal.timeout(15_000),
        });
        return res.ok ? 'revoked' : 'failed';
      } catch {
        return 'failed';
      }
    }
    return secret.header ? 'unsupported' : 'none';
  }

  /**
   * Start a person's sign-in (OAuth): the address to send them to; or, when their tokens
   * still work, their tools (they're connected).
   */
  async startSignIn(
    workspaceId: string,
    id: string,
    userId: string,
  ): Promise<{ authorizationUrl: string } | { tools: PluginTool[] }> {
    const { plugin, secret } = await this.load(workspaceId, id, userId);
    if (plugin.auth !== 'oauth') return { tools: await this.refresh(workspaceId, id, userId) };
    const state = randomBytes(24).toString('base64url');
    const provider = await this.provider(plugin, userId, secret, state);
    let result: 'AUTHORIZED' | 'REDIRECT';
    try {
      result = await auth(provider, { serverUrl: plugin.url, fetchFn: this.fetch });
    } catch (error) {
      const message = netErrorMessage(error).slice(0, 500);
      await this.note(plugin, userId, 'failing', message);
      throw new PluginError(`Couldn’t sign in to ${plugin.name}: ${message}`, 'failing');
    }
    if (result === 'AUTHORIZED') return { tools: await this.refresh(workspaceId, id, userId) };
    if (!provider.authorizationUrl) throw new PluginError('No sign-in address', 'failing');
    // The browser is sent there: a web page only (never javascript: or another scheme).
    const { protocol } = provider.authorizationUrl;
    if (protocol !== 'https:' && !(this.ctx.config.plugins.allowHttp && protocol === 'http:')) {
      throw new PluginError(`${plugin.name}’s sign-in page isn’t https`, 'failing');
    }
    await this.ctx.store.plugins.startSignIn(id, userId, state);
    return { authorizationUrl: provider.authorizationUrl.href };
  }

  /**
   * The sign-in came back: trade the code for the person's tokens, then list its tools.
   * `expected`: who must have started it (the desktop app hands the code over as its
   * signed-in person), and where it must have come back to.
   */
  async finishSignIn(
    state: string,
    code: string,
    expected?: { userId: string; desktop: boolean },
  ): Promise<{ plugin: Plugin; userId: string }> {
    const pending = await this.ctx.store.plugins.finishSignIn(state);
    if (!pending) throw new PluginError('This sign-in expired. Start it again.', 'not_found');
    const { plugin, userId } = pending;
    if (expected && expected.userId !== userId) {
      throw new PluginError('This sign-in was started by someone else.', 'not_found');
    }
    const { secret } = await this.load(plugin.workspaceId, plugin.id, userId);
    if (secret.direct?.verifier) {
      const fromDesktop = /^http:\/\/127\.0\.0\.1:\d+\/callback$/.test(
        secret.direct.redirect ?? '',
      );
      if (expected && expected.desktop !== fromDesktop) {
        throw new PluginError('This sign-in came back to the wrong place.', 'not_found');
      }
      await this.finishBuiltin(plugin, userId, secret, code);
      return { plugin, userId };
    }
    if (expected?.desktop) {
      throw new PluginError('This sign-in came back to the wrong place.', 'not_found');
    }
    try {
      await auth(await this.provider(plugin, userId, secret), {
        serverUrl: plugin.url,
        authorizationCode: code,
        fetchFn: this.fetch,
      });
    } catch (error) {
      const message = netErrorMessage(error).slice(0, 500);
      await this.note(plugin, userId, 'needs_auth', message);
      throw new PluginError(`Couldn’t sign in to ${plugin.name}: ${message}`, 'needs_auth');
    }
    await this.refresh(plugin.workspaceId, plugin.id, userId);
    await this.readIdentity(plugin.workspaceId, plugin.id, userId);
    const identity = (await this.ctx.store.plugins.connection(plugin.id, userId))?.connection
      .identity;
    await audit(this.ctx, {
      plugin,
      userId,
      account: identity?.email ?? null,
      action: 'connected',
      detail: `Signed in to ${plugin.name}`,
    });
    return { plugin, userId };
  }
}
