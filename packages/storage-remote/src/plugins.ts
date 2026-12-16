/**
 * Plugins: other apps' MCP servers a workspace connects to (GitHub, Slack, an AI app, another
 * Workspace…), whose tools its automations and buttons can call. Owners and admins add them
 * and choose who may use them and which tools; the credentials (a header's value, or OAuth
 * client details and tokens) are kept as the server hands them over, sealed by it.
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
  name: string;
  url: string;
  auth: PluginAuth;
  /** For `header` auth: the header its secret goes in. */
  headerName: string | null;
  usableBy: PluginUsableBy;
  tools: PluginTool[];
  /** Tools its admins turned off. */
  disabledTools: string[];
  status: PluginStatus;
  lastError: string | null;
  createdBy: string | null;
  createdAt: number;
  lastUsedAt: number | null;
}

interface Row {
  id: string;
  workspace_id: string;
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
  secret: string | null;
}

const toPlugin = (r: Row): Plugin => ({
  id: r.id,
  workspaceId: r.workspace_id,
  name: r.name,
  url: r.url,
  auth: r.auth,
  headerName: r.header_name,
  usableBy: r.usable_by,
  tools: r.tools ?? [],
  disabledTools: r.disabled_tools ?? [],
  status: r.status,
  lastError: r.last_error,
  createdBy: r.created_by,
  createdAt: r.created_at.getTime(),
  lastUsedAt: r.last_used_at?.getTime() ?? null,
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

  /** The plugin and its sealed secret (for connecting). */
  async withSecret(
    workspaceId: string,
    id: string,
  ): Promise<{ plugin: Plugin; secret: string | null } | null> {
    const { rows } = await this.pool.query<Row>(
      'SELECT * FROM plugins WHERE workspace_id = $1 AND id = $2',
      [workspaceId, id],
    );
    const row = rows[0];
    return row ? { plugin: toPlugin(row), secret: row.secret } : null;
  }

  async create(input: {
    workspaceId: string;
    name: string;
    url: string;
    auth: PluginAuth;
    headerName?: string | null;
    secret?: string | null;
    usableBy?: PluginUsableBy;
    createdBy: string;
  }): Promise<Plugin> {
    const { rows } = await this.pool.query<Row>(
      `INSERT INTO plugins (id, workspace_id, name, url, auth, header_name, secret, usable_by, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING *`,
      [
        randomUUID(),
        input.workspaceId,
        input.name,
        input.url,
        input.auth,
        input.headerName ?? null,
        input.secret ?? null,
        input.usableBy ?? 'admins',
        input.createdBy,
      ],
    );
    return toPlugin(rows[0]!);
  }

  async update(
    workspaceId: string,
    id: string,
    changes: { name?: string; usableBy?: PluginUsableBy; disabledTools?: string[] },
  ): Promise<Plugin | null> {
    const { rows } = await this.pool.query<Row>(
      `UPDATE plugins SET
         name = coalesce($3, name),
         usable_by = coalesce($4, usable_by),
         disabled_tools = coalesce($5, disabled_tools)
       WHERE workspace_id = $1 AND id = $2 RETURNING *`,
      [
        workspaceId,
        id,
        changes.name ?? null,
        changes.usableBy ?? null,
        changes.disabledTools ?? null,
      ],
    );
    return rows[0] ? toPlugin(rows[0]) : null;
  }

  /** Replace its sealed secret (`undefined` leaves it). */
  async setSecret(workspaceId: string, id: string, secret: string | null): Promise<void> {
    await this.pool.query('UPDATE plugins SET secret = $3 WHERE workspace_id = $1 AND id = $2', [
      workspaceId,
      id,
      secret,
    ]);
  }

  /** What connecting found: its tools (when listed), and how it went. */
  async setStatus(
    workspaceId: string,
    id: string,
    status: PluginStatus,
    lastError: string | null,
    tools?: PluginTool[],
  ): Promise<void> {
    await this.pool.query(
      `UPDATE plugins SET status = $3, last_error = $4, tools = coalesce($5::jsonb, tools)
       WHERE workspace_id = $1 AND id = $2`,
      [workspaceId, id, status, lastError, tools ? JSON.stringify(tools) : null],
    );
  }

  async touch(workspaceId: string, id: string): Promise<void> {
    await this.pool.query(
      'UPDATE plugins SET last_used_at = now() WHERE workspace_id = $1 AND id = $2',
      [workspaceId, id],
    );
  }

  async delete(workspaceId: string, id: string): Promise<boolean> {
    const { rowCount } = await this.pool.query(
      'DELETE FROM plugins WHERE workspace_id = $1 AND id = $2',
      [workspaceId, id],
    );
    return (rowCount ?? 0) > 0;
  }

  // --- Signing in (OAuth) ------------------------------------------------------------

  /** A sign-in someone started: its `state` (kept hashed), for 10 minutes. */
  async startSignIn(workspaceId: string, id: string, userId: string, state: string): Promise<void> {
    await this.pool.query(
      `UPDATE plugins SET pending_state = $3, pending_user_id = $4,
         pending_expires_at = now() + interval '10 minutes'
       WHERE workspace_id = $1 AND id = $2`,
      [workspaceId, id, hash(state), userId],
    );
  }

  /**
   * The plugin a sign-in's `state` is for (once: it's cleared), if it hasn't expired, with who
   * started it.
   */
  async finishSignIn(state: string): Promise<{ plugin: Plugin; userId: string } | null> {
    const { rows } = await this.pool.query<Row & { pending_user_id: string }>(
      `UPDATE plugins SET pending_state = NULL, pending_expires_at = NULL
       WHERE pending_state = $1 AND pending_expires_at > now()
       RETURNING *`,
      [hash(state)],
    );
    const row = rows[0];
    return row ? { plugin: toPlugin(row), userId: row.pending_user_id } : null;
  }
}
