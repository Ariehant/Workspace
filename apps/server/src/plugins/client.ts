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
import type {
  OAuthClientInformationMixed,
  OAuthClientMetadata,
  OAuthTokens,
} from '@modelcontextprotocol/sdk/shared/auth.js';
import type { Plugin, PluginStatus, PluginTool } from '@workspace/storage-remote';
import type { ServerContext } from '../context';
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
}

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
    readonly code: 'needs_auth' | 'failing' | 'not_found',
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
    const transport = new StreamableHTTPClientTransport(new URL(plugin.url), {
      fetch: this.fetch,
      ...(plugin.auth === 'oauth' && {
        authProvider: await this.provider(plugin, userId, secret),
      }),
      ...(plugin.auth === 'header' &&
        plugin.headerName &&
        secret.header && { requestInit: { headers: { [plugin.headerName]: secret.header } } }),
    });
    const client = new Client({ name: 'workspace', version: VERSION });
    try {
      await client.connect(transport);
      return await work(client, plugin);
    } catch (error) {
      if (error instanceof PluginError) throw error;
      const unauthorized =
        error instanceof UnauthorizedError || /\b401\b|unauthorized/i.test(String(error));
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

  /** The sign-in came back: trade the code for the person's tokens, then list its tools. */
  async finishSignIn(state: string, code: string): Promise<{ plugin: Plugin; userId: string }> {
    const pending = await this.ctx.store.plugins.finishSignIn(state);
    if (!pending) throw new PluginError('This sign-in expired. Start it again.', 'not_found');
    const { plugin, userId } = pending;
    const { secret } = await this.load(plugin.workspaceId, plugin.id, userId);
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
    return { plugin, userId };
  }
}
