/**
 * AI agents connected over MCP (signed in with OAuth 2.1): the apps that asked (clients,
 * registered dynamically or described by a metadata document), the connections people
 * allowed (one workspace, read or write), one-time authorization codes, and tokens.
 * Codes and tokens are kept as hashes.
 */
import { randomBytes, randomUUID } from 'node:crypto';
import type pg from 'pg';
import { hashSecret } from './accounts';

export type AgentScope = 'read' | 'write';

export interface OAuthClient {
  id: string;
  kind: 'registered' | 'metadata';
  name: string;
  uri: string | null;
  redirectUris: string[];
  /** When a metadata document was last read (null for registered clients). */
  fetchedAt: number | null;
}

export interface AgentConnection {
  id: string;
  userId: string;
  workspaceId: string;
  workspaceName: string;
  clientId: string;
  clientName: string;
  scope: AgentScope;
  /** The MCP server the tokens are for (its URL). */
  resource: string;
  createdAt: number;
  lastUsedAt: number | null;
}

export interface AuthorizationCode {
  userId: string;
  workspaceId: string;
  clientId: string;
  scope: AgentScope;
  redirectUri: string;
  challenge: string;
  resource: string;
}

export interface IssuedTokens {
  accessToken: string;
  refreshToken: string;
  /** Seconds the access token lasts. */
  expiresIn: number;
}

const token = (prefix: string) => `${prefix}_${randomBytes(32).toString('base64url')}`;

interface ConnectionRow {
  id: string;
  user_id: string;
  workspace_id: string;
  workspace_name: string;
  client_id: string;
  client_name: string;
  scope: AgentScope;
  resource: string;
  created_at: Date;
  last_used_at: Date | null;
}

const toConnection = (r: ConnectionRow): AgentConnection => ({
  id: r.id,
  userId: r.user_id,
  workspaceId: r.workspace_id,
  workspaceName: r.workspace_name,
  clientId: r.client_id,
  clientName: r.client_name,
  scope: r.scope,
  resource: r.resource,
  createdAt: r.created_at.getTime(),
  lastUsedAt: r.last_used_at?.getTime() ?? null,
});

const CONNECTION = `SELECT c.id, c.user_id, c.workspace_id, w.name AS workspace_name, c.client_id,
  c.client_name, c.scope, c.resource, c.created_at, c.last_used_at
  FROM agent_connections c JOIN workspaces w ON w.id = c.workspace_id`;

export class Agents {
  constructor(private readonly pool: pg.Pool) {}

  // --- Clients ------------------------------------------------------------------------

  async client(id: string): Promise<OAuthClient | null> {
    const { rows } = await this.pool.query<{
      id: string;
      kind: OAuthClient['kind'];
      name: string;
      uri: string | null;
      redirect_uris: string[];
      fetched_at: Date | null;
    }>('SELECT id, kind, name, uri, redirect_uris, fetched_at FROM oauth_clients WHERE id = $1', [
      id,
    ]);
    const r = rows[0];
    return r
      ? {
          id: r.id,
          kind: r.kind,
          name: r.name,
          uri: r.uri,
          redirectUris: r.redirect_uris,
          fetchedAt: r.fetched_at?.getTime() ?? null,
        }
      : null;
  }

  /** Dynamic Client Registration: a new client id. */
  async registerClient(input: {
    name: string;
    uri: string | null;
    redirectUris: string[];
  }): Promise<string> {
    const id = `wsc_${randomBytes(16).toString('base64url')}`;
    await this.pool.query(
      `INSERT INTO oauth_clients (id, kind, name, uri, redirect_uris) VALUES ($1, 'registered', $2, $3, $4)`,
      [id, input.name, input.uri, input.redirectUris],
    );
    return id;
  }

  /** A client described by its metadata document (its URL is its id), as last read. */
  async putMetadataClient(input: {
    id: string;
    name: string;
    uri: string | null;
    redirectUris: string[];
  }): Promise<void> {
    await this.pool.query(
      `INSERT INTO oauth_clients (id, kind, name, uri, redirect_uris, fetched_at)
       VALUES ($1, 'metadata', $2, $3, $4, now())
       ON CONFLICT (id) DO UPDATE SET name = $2, uri = $3, redirect_uris = $4, fetched_at = now()
       WHERE oauth_clients.kind = 'metadata'`,
      [input.id, input.name, input.uri, input.redirectUris],
    );
  }

  // --- Codes --------------------------------------------------------------------------

  /** A one-time authorization code for an allowed request. */
  async putCode(input: AuthorizationCode, ttlMs: number): Promise<string> {
    const code = token('wsa');
    await this.pool.query(
      `INSERT INTO oauth_codes (code_hash, user_id, workspace_id, client_id, scope, redirect_uri,
         challenge, resource, expires_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, now() + $9 * interval '1 millisecond')`,
      [
        hashSecret(code),
        input.userId,
        input.workspaceId,
        input.clientId,
        input.scope,
        input.redirectUri,
        input.challenge,
        input.resource,
        ttlMs,
      ],
    );
    return code;
  }

  /** Take a code (once); null if unknown or expired. */
  async takeCode(code: string): Promise<AuthorizationCode | null> {
    const { rows } = await this.pool.query<{
      user_id: string;
      workspace_id: string;
      client_id: string;
      scope: AgentScope;
      redirect_uri: string;
      challenge: string;
      resource: string;
      live: boolean;
    }>(
      `DELETE FROM oauth_codes WHERE code_hash = $1
       RETURNING user_id, workspace_id, client_id, scope, redirect_uri, challenge, resource,
         expires_at > now() AS live`,
      [hashSecret(code)],
    );
    const r = rows[0];
    if (!r?.live) return null;
    return {
      userId: r.user_id,
      workspaceId: r.workspace_id,
      clientId: r.client_id,
      scope: r.scope,
      redirectUri: r.redirect_uri,
      challenge: r.challenge,
      resource: r.resource,
    };
  }

  // --- Connections and tokens -----------------------------------------------------------

  /**
   * A connection for an exchanged code, with its first tokens. One per person, workspace and
   * app: allowing the same app again replaces the earlier connection (and its tokens).
   */
  async connect(
    code: AuthorizationCode,
    clientName: string,
    ttl: { accessMs: number; refreshMs: number },
  ): Promise<{ connectionId: string; tokens: IssuedTokens }> {
    const db = await this.pool.connect();
    try {
      await db.query('BEGIN');
      await db.query(
        `UPDATE agent_connections SET revoked_at = now()
         WHERE user_id = $1 AND workspace_id = $2 AND client_id = $3 AND revoked_at IS NULL`,
        [code.userId, code.workspaceId, code.clientId],
      );
      const id = randomUUID();
      await db.query(
        `INSERT INTO agent_connections (id, user_id, workspace_id, client_id, client_name, scope, resource)
         VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [id, code.userId, code.workspaceId, code.clientId, clientName, code.scope, code.resource],
      );
      const tokens = await this.issue(db, id, ttl);
      await db.query('COMMIT');
      return { connectionId: id, tokens };
    } catch (error) {
      await db.query('ROLLBACK');
      throw error;
    } finally {
      db.release();
    }
  }

  private async issue(
    db: pg.PoolClient | pg.Pool,
    connectionId: string,
    ttl: { accessMs: number; refreshMs: number },
  ): Promise<IssuedTokens> {
    const accessToken = token('wsat');
    const refreshToken = token('wsrt');
    await db.query(
      `INSERT INTO agent_tokens (token_hash, connection_id, kind, expires_at) VALUES
         ($1, $3, 'access', now() + $4 * interval '1 millisecond'),
         ($2, $3, 'refresh', now() + $5 * interval '1 millisecond')`,
      [
        hashSecret(accessToken),
        hashSecret(refreshToken),
        connectionId,
        ttl.accessMs,
        ttl.refreshMs,
      ],
    );
    return { accessToken, refreshToken, expiresIn: Math.floor(ttl.accessMs / 1000) };
  }

  /**
   * Trade a refresh token for new tokens (it's rotated: used once). A refresh token used a
   * second time was copied: the whole connection is revoked (`'reused'`).
   */
  async refresh(
    refreshToken: string,
    ttl: { accessMs: number; refreshMs: number },
  ): Promise<{ connection: AgentConnection; tokens: IssuedTokens } | 'reused' | null> {
    const db = await this.pool.connect();
    try {
      await db.query('BEGIN');
      const { rows } = await db.query<{ connection_id: string; used: boolean; live: boolean }>(
        `SELECT t.connection_id, t.used_at IS NOT NULL AS used,
           t.expires_at > now() AND c.revoked_at IS NULL AS live
         FROM agent_tokens t JOIN agent_connections c ON c.id = t.connection_id
         WHERE t.token_hash = $1 AND t.kind = 'refresh' FOR UPDATE OF t`,
        [hashSecret(refreshToken)],
      );
      const r = rows[0];
      if (!r) {
        await db.query('ROLLBACK');
        return null;
      }
      if (r.used) {
        await db.query('UPDATE agent_connections SET revoked_at = now() WHERE id = $1', [
          r.connection_id,
        ]);
        await db.query('DELETE FROM agent_tokens WHERE connection_id = $1', [r.connection_id]);
        await db.query('COMMIT');
        return 'reused';
      }
      if (!r.live) {
        await db.query('ROLLBACK');
        return null;
      }
      await db.query('UPDATE agent_tokens SET used_at = now() WHERE token_hash = $1', [
        hashSecret(refreshToken),
      ]);
      // Earlier access tokens stay valid until they expire (requests in flight).
      const tokens = await this.issue(db, r.connection_id, ttl);
      const connection = (
        await db.query<ConnectionRow>(`${CONNECTION} WHERE c.id = $1`, [r.connection_id])
      ).rows[0]!;
      await db.query('COMMIT');
      return { connection: toConnection(connection), tokens };
    } catch (error) {
      await db.query('ROLLBACK');
      throw error;
    } finally {
      db.release();
    }
  }

  /** The connection an access token belongs to, if the token is live; marks it used. */
  async byAccessToken(accessToken: string): Promise<AgentConnection | null> {
    const { rows } = await this.pool.query<ConnectionRow>(
      `${CONNECTION} JOIN agent_tokens t ON t.connection_id = c.id
       WHERE t.token_hash = $1 AND t.kind = 'access' AND t.expires_at > now()
         AND c.revoked_at IS NULL`,
      [hashSecret(accessToken)],
    );
    const r = rows[0];
    if (!r) return null;
    // Not on every request: about once a minute.
    if (!r.last_used_at || Date.now() - r.last_used_at.getTime() > 60_000) {
      await this.pool.query('UPDATE agent_connections SET last_used_at = now() WHERE id = $1', [
        r.id,
      ]);
      r.last_used_at = new Date();
    }
    return toConnection(r);
  }

  /**
   * Revoke a token (RFC 7009): a refresh token ends its connection; an access token just
   * stops working. Unknown tokens are fine.
   */
  async revokeToken(value: string): Promise<void> {
    const { rows } = await this.pool.query<{ connection_id: string; kind: string }>(
      'DELETE FROM agent_tokens WHERE token_hash = $1 RETURNING connection_id, kind',
      [hashSecret(value)],
    );
    const r = rows[0];
    if (r?.kind === 'refresh') await this.revokeConnection(r.connection_id);
  }

  /** Someone's live connections, newest first. */
  async connections(userId: string): Promise<AgentConnection[]> {
    const { rows } = await this.pool.query<ConnectionRow>(
      `${CONNECTION} WHERE c.user_id = $1 AND c.revoked_at IS NULL ORDER BY c.created_at DESC`,
      [userId],
    );
    return rows.map(toConnection);
  }

  /** End a connection (its tokens go). With `userId`, only that person's. */
  async revokeConnection(id: string, userId?: string): Promise<boolean> {
    const { rowCount } = await this.pool.query(
      `UPDATE agent_connections SET revoked_at = now()
       WHERE id = $1 AND revoked_at IS NULL AND ($2::uuid IS NULL OR user_id = $2)`,
      [id, userId ?? null],
    );
    await this.pool.query('DELETE FROM agent_tokens WHERE connection_id = $1', [id]);
    return (rowCount ?? 0) > 0;
  }

  /** Drop expired codes and tokens (a job). */
  async sweep(): Promise<void> {
    await this.pool.query('DELETE FROM oauth_codes WHERE expires_at < now()');
    await this.pool.query('DELETE FROM agent_tokens WHERE expires_at < now()');
  }

  // --- The workspace's switch -----------------------------------------------------------

  async allowed(workspaceId: string): Promise<boolean> {
    const { rows } = await this.pool.query<{ agents_allowed: boolean }>(
      'SELECT agents_allowed FROM workspaces WHERE id = $1',
      [workspaceId],
    );
    return rows[0]?.agents_allowed ?? false;
  }

  async setAllowed(workspaceId: string, allowed: boolean): Promise<void> {
    await this.pool.query('UPDATE workspaces SET agents_allowed = $2 WHERE id = $1', [
      workspaceId,
      allowed,
    ]);
  }
}
