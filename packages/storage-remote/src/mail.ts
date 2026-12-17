/**
 * Mail accounts for the Inbox: the Gmail and Outlook accounts a person connected to a
 * workspace's mail integration (a plugin from the directory) in Settings → Integrations.
 * Unlike other integrations, one person may connect several accounts to the same one; each is
 * kept by its address, with its tokens sealed by the server.
 */
import { createHash, randomUUID } from 'node:crypto';
import type pg from 'pg';

export type MailAccountStatus = 'connected' | 'needs_auth' | 'failing';

export interface MailAccount {
  id: string;
  pluginId: string;
  workspaceId: string;
  /** The directory app (`gmail`, `outlook`). */
  catalogKey: string | null;
  userId: string;
  email: string;
  name: string;
  status: MailAccountStatus;
  lastError: string | null;
  createdAt: number;
  lastUsedAt: number | null;
}

interface Row {
  id: string;
  plugin_id: string;
  workspace_id: string;
  catalog_key: string | null;
  user_id: string;
  email: string;
  name: string;
  secret: string;
  status: MailAccountStatus;
  last_error: string | null;
  created_at: Date;
  last_used_at: Date | null;
}

const toAccount = (r: Row): MailAccount => ({
  id: r.id,
  pluginId: r.plugin_id,
  workspaceId: r.workspace_id,
  catalogKey: r.catalog_key,
  userId: r.user_id,
  email: r.email,
  name: r.name,
  status: r.status,
  lastError: r.last_error,
  createdAt: r.created_at.getTime(),
  lastUsedAt: r.last_used_at?.getTime() ?? null,
});

const hash = (state: string) => createHash('sha256').update(state).digest();

const SELECT = `SELECT a.*, p.workspace_id, p.catalog_key FROM mail_accounts a JOIN plugins p ON p.id = a.plugin_id`;

export class MailAccounts {
  constructor(private readonly pool: pg.Pool) {}

  /** A person's accounts in a workspace, oldest first. */
  async list(workspaceId: string, userId: string): Promise<MailAccount[]> {
    const { rows } = await this.pool.query<Row>(
      `${SELECT} WHERE p.workspace_id = $1 AND a.user_id = $2 ORDER BY a.created_at, a.email`,
      [workspaceId, userId],
    );
    return rows.map(toAccount);
  }

  /** One of a person's accounts with its sealed secret, or null (not theirs, or gone). */
  async get(
    workspaceId: string,
    userId: string,
    id: string,
  ): Promise<{ account: MailAccount; secret: string } | null> {
    const { rows } = await this.pool.query<Row>(
      `${SELECT} WHERE p.workspace_id = $1 AND a.user_id = $2 AND a.id = $3`,
      [workspaceId, userId, id],
    );
    const row = rows[0];
    return row ? { account: toAccount(row), secret: row.secret } : null;
  }

  /** Keep an account after a sign-in: a new one, or the same address signed in again. */
  async save(input: {
    pluginId: string;
    userId: string;
    email: string;
    name: string;
    secret: string;
  }): Promise<string> {
    const { rows } = await this.pool.query<{ id: string }>(
      `INSERT INTO mail_accounts (id, plugin_id, user_id, email, name, secret)
       VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (plugin_id, user_id, email) DO UPDATE SET
         secret = excluded.secret, name = excluded.name, status = 'connected', last_error = NULL
       RETURNING id`,
      [
        randomUUID(),
        input.pluginId,
        input.userId,
        input.email.trim().toLowerCase(),
        input.name,
        input.secret,
      ],
    );
    return rows[0]!.id;
  }

  /** New tokens (after a refresh). */
  async setSecret(id: string, secret: string): Promise<void> {
    await this.pool.query('UPDATE mail_accounts SET secret = $2 WHERE id = $1', [id, secret]);
  }

  async setStatus(id: string, status: MailAccountStatus, lastError: string | null): Promise<void> {
    await this.pool.query('UPDATE mail_accounts SET status = $2, last_error = $3 WHERE id = $1', [
      id,
      status,
      lastError,
    ]);
  }

  async touch(id: string): Promise<void> {
    await this.pool.query('UPDATE mail_accounts SET last_used_at = now() WHERE id = $1', [id]);
  }

  /** Disconnect one of a person's accounts. */
  async delete(workspaceId: string, userId: string, id: string): Promise<boolean> {
    const { rowCount } = await this.pool.query(
      `DELETE FROM mail_accounts a USING plugins p
       WHERE p.id = a.plugin_id AND p.workspace_id = $1 AND a.user_id = $2 AND a.id = $3`,
      [workspaceId, userId, id],
    );
    return (rowCount ?? 0) > 0;
  }

  /** Disconnect all of a person's accounts with one mail integration. */
  async deleteFor(pluginId: string, userId: string): Promise<number> {
    const { rowCount } = await this.pool.query(
      'DELETE FROM mail_accounts WHERE plugin_id = $1 AND user_id = $2',
      [pluginId, userId],
    );
    return rowCount ?? 0;
  }

  // --- Signing in -------------------------------------------------------------------

  /** A sign-in someone started: its `state` (kept hashed) and PKCE verifier, for 10 minutes. */
  async startSignIn(input: {
    pluginId: string;
    userId: string;
    state: string;
    verifier: string;
  }): Promise<void> {
    await this.pool.query('DELETE FROM mail_signins WHERE expires_at < now()');
    await this.pool.query(
      `INSERT INTO mail_signins (state, plugin_id, user_id, verifier, expires_at)
       VALUES ($1, $2, $3, $4, now() + interval '10 minutes')`,
      [hash(input.state), input.pluginId, input.userId, input.verifier],
    );
  }

  /** Who a sign-in's `state` is for, once (it's removed), if it hasn't expired. */
  async finishSignIn(
    state: string,
  ): Promise<{ pluginId: string; workspaceId: string; userId: string; verifier: string } | null> {
    const { rows } = await this.pool.query<{
      plugin_id: string;
      user_id: string;
      verifier: string;
      workspace_id: string;
    }>(
      `WITH done AS (
         DELETE FROM mail_signins WHERE state = $1 AND expires_at > now()
         RETURNING plugin_id, user_id, verifier
       )
       SELECT done.*, p.workspace_id FROM done JOIN plugins p ON p.id = done.plugin_id`,
      [hash(state)],
    );
    const row = rows[0];
    return row
      ? {
          pluginId: row.plugin_id,
          workspaceId: row.workspace_id,
          userId: row.user_id,
          verifier: row.verifier,
        }
      : null;
  }
}
