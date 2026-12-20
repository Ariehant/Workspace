/**
 * Plugins (shown as "Integrations"): other apps' MCP servers a workspace turns on (GitHub,
 * Slack, Linear, another Workspace…), whose tools its people use in pages, buttons and
 * automations. Owners and admins turn them on and choose who may use them and which tools;
 * each person then connects their own account (a connection: their sealed sign-in or token).
 * An app that signs in with OAuth keeps one client for the workspace: one its admins
 * registered with the app, or one it registered itself.
 */
import { createHash, randomUUID } from 'node:crypto';
import type pg from 'pg';

export type PluginAuth = 'none' | 'header' | 'oauth';
export type PluginUsableBy = 'admins' | 'members';
export type PluginStatus = 'new' | 'connected' | 'needs_auth' | 'failing';

/** A tool a plugin offers, as it last listed it. */
export interface PluginTool {
  name: string;
  title: string | null;
  description: string;
  /** JSON Schema of its arguments (an object). */
  inputSchema: Record<string, unknown>;
  /** The server says it only reads. */
  readOnly: boolean;
}

export interface Plugin {
  id: string;
  workspaceId: string;
  /** The directory app it's from (`github`, `linear`…), or null for one added by address. */
  catalogKey: string | null;
  name: string;
  url: string;
  auth: PluginAuth;
  /** For `header` auth: the header its secret goes in. */
  headerName: string | null;
  usableBy: PluginUsableBy;
  tools: PluginTool[];
  /** Tools its admins turned off. */
  disabledTools: string[];
  /** How reaching it went last (for one without sign-in; else each connection says). */
  status: PluginStatus;
  lastError: string | null;
  /** Does it have an OAuth client (its admins', or one it registered)? */
  hasOauthClient: boolean;
  createdBy: string | null;
  createdAt: number;
  lastUsedAt: number | null;
}

/** Who a connected account is, as the app (or its sign-in) said. */
export interface AccountIdentity {
  /** The app's own id for the account. */
  providerAccountId: string | null;
  email: string | null;
  /** The app says the email is verified (null: it doesn't say, or shares no email). */
  emailVerified: boolean | null;
  /** Where it was read: `google`, `microsoft`, `github`, or `app` (one of its tools). */
  source: string | null;
}

/** A person's own account with a plugin. */
export interface PluginConnection {
  pluginId: string;
  userId: string;
  status: PluginStatus;
  lastError: string | null;
  createdAt: number;
  lastUsedAt: number | null;
  identity: AccountIdentity;
}

/** Someone else already linked this account (the same id at the app) to the plugin. */
export class AccountTakenError extends Error {
  constructor() {
    super('That account is already connected by someone else in this workspace.');
    this.name = 'AccountTakenError';
  }
}

interface Row {
  id: string;
  workspace_id: string;
  catalog_key: string | null;
  oauth_client: string | null;
  name: string;
  url: string;
  auth: PluginAuth;
  header_name: string | null;
  usable_by: PluginUsableBy;
  tools: PluginTool[];
  disabled_tools: string[];
  status: PluginStatus;
  last_error: string | null;
  created_by: string | null;
  created_at: Date;
  last_used_at: Date | null;
}

interface ConnectionRow {
  plugin_id: string;
  user_id: string;
  secret: string | null;
  status: PluginStatus;
  last_error: string | null;
  created_at: Date;
  last_used_at: Date | null;
  provider_account_id: string | null;
  account_email: string | null;
  email_verified: boolean | null;
  identity_source: string | null;
}

const toPlugin = (r: Row): Plugin => ({
  id: r.id,
  workspaceId: r.workspace_id,
  catalogKey: r.catalog_key,
  name: r.name,
  url: r.url,
  auth: r.auth,
  headerName: r.header_name,
  usableBy: r.usable_by,
  tools: r.tools ?? [],
  disabledTools: r.disabled_tools ?? [],
  status: r.status,
  lastError: r.last_error,
  hasOauthClient: r.oauth_client !== null,
  createdBy: r.created_by,
  createdAt: r.created_at.getTime(),
  lastUsedAt: r.last_used_at?.getTime() ?? null,
});

const toConnection = (r: ConnectionRow): PluginConnection => ({
  pluginId: r.plugin_id,
  userId: r.user_id,
  status: r.status,
  lastError: r.last_error,
  createdAt: r.created_at.getTime(),
  lastUsedAt: r.last_used_at?.getTime() ?? null,
  identity: {
    providerAccountId: r.provider_account_id,
    email: r.account_email,
    emailVerified: r.email_verified,
    source: r.identity_source,
  },
});

const hash = (state: string) => createHash('sha256').update(state).digest();

export class Plugins {
  constructor(private readonly pool: pg.Pool) {}

  async list(workspaceId: string): Promise<Plugin[]> {
    const { rows } = await this.pool.query<Row>(
      'SELECT * FROM plugins WHERE workspace_id = $1 ORDER BY created_at, id',
      [workspaceId],
    );
    return rows.map(toPlugin);
  }

  async get(workspaceId: string, id: string): Promise<Plugin | null> {
    const { rows } = await this.pool.query<Row>(
      'SELECT * FROM plugins WHERE workspace_id = $1 AND id = $2',
      [workspaceId, id],
    );
    return rows[0] ? toPlugin(rows[0]) : null;
  }

  async create(input: {
    workspaceId: string;
    catalogKey?: string | null;
    name: string;
    url: string;
    auth: PluginAuth;
    headerName?: string | null;
    /** A sealed OAuth client its admins registered with the app. */
    oauthClient?: string | null;
    usableBy?: PluginUsableBy;
    createdBy: string;
  }): Promise<Plugin> {
    const { rows } = await this.pool.query<Row>(
      `INSERT INTO plugins (id, workspace_id, catalog_key, name, url, auth, header_name,
         oauth_client, usable_by, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) RETURNING *`,
      [
        randomUUID(),
        input.workspaceId,
        input.catalogKey ?? null,
        input.name,
        input.url,
        input.auth,
        input.headerName ?? null,
        input.oauthClient ?? null,
        input.usableBy ?? 'admins',
        input.createdBy,
      ],
    );
    return toPlugin(rows[0]!);
  }

  async update(
    workspaceId: string,
    id: string,
    changes: {
      name?: string;
      url?: string;
      usableBy?: PluginUsableBy;
      disabledTools?: string[];
    },
  ): Promise<Plugin | null> {
    const { rows } = await this.pool.query<Row>(
      `UPDATE plugins SET
         name = coalesce($3, name),
         usable_by = coalesce($4, usable_by),
         disabled_tools = coalesce($5, disabled_tools),
         url = coalesce($6, url)
       WHERE workspace_id = $1 AND id = $2 RETURNING *`,
      [
        workspaceId,
        id,
        changes.name ?? null,
        changes.usableBy ?? null,
        changes.disabledTools ?? null,
        changes.url ?? null,
      ],
    );
    return rows[0] ? toPlugin(rows[0]) : null;
  }

  /** Its sealed OAuth client, or null. */
  async oauthClient(workspaceId: string, id: string): Promise<string | null> {
    const { rows } = await this.pool.query<{ oauth_client: string | null }>(
      'SELECT oauth_client FROM plugins WHERE workspace_id = $1 AND id = $2',
      [workspaceId, id],
    );
    return rows[0]?.oauth_client ?? null;
  }

  async setOauthClient(workspaceId: string, id: string, sealed: string | null): Promise<void> {
    await this.pool.query(
      'UPDATE plugins SET oauth_client = $3 WHERE workspace_id = $1 AND id = $2',
      [workspaceId, id, sealed],
    );
  }

  /** What connecting found: its tools (when listed), and how it went (`status`: for one
   * without sign-in; null leaves it). */
  async setStatus(
    workspaceId: string,
    id: string,
    status: PluginStatus | null,
    lastError: string | null,
    tools?: PluginTool[],
  ): Promise<void> {
    await this.pool.query(
      `UPDATE plugins SET status = coalesce($3, status),
         last_error = CASE WHEN $3::text IS NULL THEN last_error ELSE $4 END,
         tools = coalesce($5::jsonb, tools)
       WHERE workspace_id = $1 AND id = $2`,
      [workspaceId, id, status, lastError, tools ? JSON.stringify(tools) : null],
    );
  }

  async delete(workspaceId: string, id: string): Promise<boolean> {
    const { rowCount } = await this.pool.query(
      'DELETE FROM plugins WHERE workspace_id = $1 AND id = $2',
      [workspaceId, id],
    );
    return (rowCount ?? 0) > 0;
  }

  // --- Each person's connection -----------------------------------------------------

  /** A person's connection and its sealed secret, or null. */
  async connection(
    pluginId: string,
    userId: string,
  ): Promise<{ connection: PluginConnection; secret: string | null } | null> {
    const { rows } = await this.pool.query<ConnectionRow>(
      'SELECT * FROM plugin_connections WHERE plugin_id = $1 AND user_id = $2',
      [pluginId, userId],
    );
    const row = rows[0];
    return row ? { connection: toConnection(row), secret: row.secret } : null;
  }

  /** A person's connections to a workspace's plugins. */
  async connectionsFor(workspaceId: string, userId: string): Promise<PluginConnection[]> {
    const { rows } = await this.pool.query<ConnectionRow>(
      `SELECT c.* FROM plugin_connections c JOIN plugins p ON p.id = c.plugin_id
       WHERE p.workspace_id = $1 AND c.user_id = $2`,
      [workspaceId, userId],
    );
    return rows.map(toConnection);
  }

  /** Keep a person's sealed secret (making their connection if it's new). */
  async saveConnection(pluginId: string, userId: string, secret: string | null): Promise<void> {
    await this.pool.query(
      `INSERT INTO plugin_connections (plugin_id, user_id, secret) VALUES ($1, $2, $3)
       ON CONFLICT (plugin_id, user_id) DO UPDATE SET secret = excluded.secret`,
      [pluginId, userId, secret],
    );
  }

  async setConnectionStatus(
    pluginId: string,
    userId: string,
    status: PluginStatus,
    lastError: string | null,
  ): Promise<void> {
    await this.pool.query(
      `UPDATE plugin_connections SET status = $3, last_error = $4
       WHERE plugin_id = $1 AND user_id = $2`,
      [pluginId, userId, status, lastError],
    );
  }

  async touch(workspaceId: string, id: string, userId?: string): Promise<void> {
    await this.pool.query(
      'UPDATE plugins SET last_used_at = now() WHERE workspace_id = $1 AND id = $2',
      [workspaceId, id],
    );
    if (userId) {
      await this.pool.query(
        'UPDATE plugin_connections SET last_used_at = now() WHERE plugin_id = $1 AND user_id = $2',
        [id, userId],
      );
    }
  }

  /**
   * Who a person's connected account is. Refused (`AccountTakenError`) when someone else in
   * the workspace has the same account linked to this plugin.
   */
  async setIdentity(pluginId: string, userId: string, identity: AccountIdentity): Promise<void> {
    try {
      await this.pool.query(
        `UPDATE plugin_connections SET provider_account_id = $3, account_email = $4,
           email_verified = $5, identity_source = $6
         WHERE plugin_id = $1 AND user_id = $2`,
        [
          pluginId,
          userId,
          identity.providerAccountId,
          identity.email,
          identity.emailVerified,
          identity.source,
        ],
      );
    } catch (error) {
      if ((error as { code?: string }).code === '23505') throw new AccountTakenError();
      throw error;
    }
  }

  /** Who else has this account linked to the plugin (to refuse before keeping tokens). */
  async accountHolder(pluginId: string, providerAccountId: string): Promise<string | null> {
    const { rows } = await this.pool.query<{ user_id: string }>(
      'SELECT user_id FROM plugin_connections WHERE plugin_id = $1 AND provider_account_id = $2',
      [pluginId, providerAccountId],
    );
    return rows[0]?.user_id ?? null;
  }

  /** Every stored secret still kept as given (`plain:`), to seal once a key exists. */
  async plainSecrets(): Promise<
    { kind: 'connection' | 'client'; pluginId: string; userId: string | null; secret: string }[]
  > {
    const connections = await this.pool.query<{
      plugin_id: string;
      user_id: string;
      secret: string;
    }>("SELECT plugin_id, user_id, secret FROM plugin_connections WHERE secret LIKE 'plain:%'");
    const clients = await this.pool.query<{ id: string; oauth_client: string }>(
      "SELECT id, oauth_client FROM plugins WHERE oauth_client LIKE 'plain:%'",
    );
    return [
      ...connections.rows.map((r) => ({
        kind: 'connection' as const,
        pluginId: r.plugin_id,
        userId: r.user_id,
        secret: r.secret,
      })),
      ...clients.rows.map((r) => ({
        kind: 'client' as const,
        pluginId: r.id,
        userId: null,
        secret: r.oauth_client,
      })),
    ];
  }

  /** Replace a plain secret with its sealed form (only if it's still the plain one). */
  async resealed(
    kind: 'connection' | 'client',
    pluginId: string,
    userId: string | null,
    plain: string,
    sealed: string,
  ): Promise<void> {
    if (kind === 'client') {
      await this.pool.query(
        'UPDATE plugins SET oauth_client = $3 WHERE id = $1 AND oauth_client = $2',
        [pluginId, plain, sealed],
      );
    } else {
      await this.pool.query(
        'UPDATE plugin_connections SET secret = $4 WHERE plugin_id = $1 AND user_id = $2 AND secret = $3',
        [pluginId, userId, plain, sealed],
      );
    }
  }

  async deleteConnection(pluginId: string, userId: string): Promise<boolean> {
    const { rowCount } = await this.pool.query(
      'DELETE FROM plugin_connections WHERE plugin_id = $1 AND user_id = $2',
      [pluginId, userId],
    );
    return (rowCount ?? 0) > 0;
  }

  // --- Signing in (OAuth) ------------------------------------------------------------

  /** A sign-in someone started: its `state` (kept hashed), for 10 minutes. */
  async startSignIn(pluginId: string, userId: string, state: string): Promise<void> {
    await this.pool.query(
      `INSERT INTO plugin_connections (plugin_id, user_id, pending_state, pending_expires_at)
       VALUES ($1, $2, $3, now() + interval '10 minutes')
       ON CONFLICT (plugin_id, user_id) DO UPDATE SET
         pending_state = excluded.pending_state, pending_expires_at = excluded.pending_expires_at`,
      [pluginId, userId, hash(state)],
    );
  }

  /**
   * The plugin and person a sign-in's `state` is for (once: it's cleared), if it hasn't
   * expired.
   */
  async finishSignIn(state: string): Promise<{ plugin: Plugin; userId: string } | null> {
    const { rows } = await this.pool.query<{ plugin_id: string; user_id: string }>(
      `UPDATE plugin_connections SET pending_state = NULL, pending_expires_at = NULL
       WHERE pending_state = $1 AND pending_expires_at > now()
       RETURNING plugin_id, user_id`,
      [hash(state)],
    );
    const row = rows[0];
    if (!row) return null;
    const found = await this.pool.query<Row>('SELECT * FROM plugins WHERE id = $1', [
      row.plugin_id,
    ]);
    return found.rows[0] ? { plugin: toPlugin(found.rows[0]), userId: row.user_id } : null;
  }
}
