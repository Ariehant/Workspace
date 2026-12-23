import { randomUUID } from 'node:crypto';
import pg from 'pg';
import * as Y from 'yjs';
import { Accounts } from './accounts';
import { AutomationSecrets, FormLinks } from './forms';
import { ShareLinks } from './share-links';
import { FileUploads } from './file-uploads';
import { Agents } from './agents';
import { Plugins } from './plugins';
import { ConnectedEvents } from './connected-events';
import { MailAccounts } from './mail';
import { Integrations } from './integrations';
import { IntegrationWebhooks } from './webhooks';
import { SshKeys } from './ssh-keys';
import { E2eStore } from './e2e';
import { DatabaseRulesStore } from './database-rules';
import { Jobs } from './jobs';
import { migrate } from './migrations';
import { SearchIndex } from './search';
import { AccessRequests } from './access-requests';
import { Notifications } from './notifications';
import { Pages } from './pages';
import { Scopes } from './scopes';
import { Teams } from './teams';

/** One stored update of the workspace log. */
export interface LoggedUpdate {
  seq: number;
  docId: string;
  data: Uint8Array;
  /** The device that pushed it (null for compacted rows). */
  deviceId: string | null;
  /** Who made it (null for compacted rows and the server's own). */
  userId?: string | null;
  /** A sealed update of an encrypted scope's doc (not Yjs: only its members can open it). */
  sealed?: boolean;
}

export interface NewUpdate {
  docId: string;
  data: Uint8Array;
  deviceId?: string | null;
  /** Who made it (null: the server, or before accounts made edits). */
  userId?: string | null;
  /** Sealed under this epoch's key (a doc of an encrypted scope); plain Yjs when left out. */
  sealedEpoch?: number;
}

/**
 * An update that doesn't fit its doc's scope: plain Yjs for a doc of an encrypted scope,
 * a sealed one for any other doc, or sealed under an epoch that isn't the scope's current.
 * The store refuses these whoever asks, so nothing the server does can put readable
 * content where only sealed bytes belong.
 */
export class SealedMismatchError extends Error {
  constructor(
    readonly docId: string,
    reason: string,
  ) {
    super(`${reason} (${docId})`);
    this.name = 'SealedMismatchError';
  }
}

/** The name of a workspace's first owner (`w` is the workspace), as SQL. */
const OWNER = `(SELECT u.name FROM workspace_members o JOIN users u ON u.id = o.user_id
  WHERE o.workspace_id = w.id AND o.role = 'owner' ORDER BY o.created_at LIMIT 1)`;

export interface Workspace {
  id: string;
  name: string;
  createdAt: Date;
}

/** A workspace role; "bot" is an integration's (Phase 6 M5): shared pages only. */
export type MemberRole = 'owner' | 'admin' | 'member' | 'guest' | 'bot';

/**
 * The most a member may do anywhere in the workspace: an Editor ("edit"), Commenter
 * ("comment") or Viewer ("view"). Only members have less than "edit".
 */
export type MemberAccess = 'edit' | 'comment' | 'view';

/** Someone's place in a workspace: their role, and for a member, their access. */
export interface Membership {
  role: MemberRole;
  access: MemberAccess;
}

/** Whether they may add things to the workspace (pages, teamspaces, files): not guests, bots, commenters or viewers. */
export const contributes = (m: Membership | null): boolean =>
  !!m && (m.role === 'owner' || m.role === 'admin' || (m.role === 'member' && m.access === 'edit'));

export interface FileMeta {
  id: string;
  name: string;
  mime: string;
  size: number;
}

// bigint (int8) as a JS number: seq values stay far below 2^53.
pg.types.setTypeParser(20, (value) => Number(value));

const toBytes = (data: Buffer) => new Uint8Array(data.buffer, data.byteOffset, data.byteLength);

/**
 * The server's storage in Postgres. Every doc read and write is scoped to a workspace:
 * a doc id means nothing outside its workspace.
 */
export class PgStore {
  readonly pool: pg.Pool;
  readonly accounts: Accounts;
  readonly search: SearchIndex;
  readonly teams: Teams;
  readonly scopes: Scopes;
  readonly notifications: Notifications;
  readonly accessRequests: AccessRequests;
  readonly pages: Pages;
  readonly jobs: Jobs;
  readonly formLinks: FormLinks;
  readonly shareLinks: ShareLinks;
  readonly automationSecrets: AutomationSecrets;
  readonly integrations: Integrations;
  readonly agents: Agents;
  readonly plugins: Plugins;
  readonly mailAccounts: MailAccounts;
  /** The activity log of connected apps (Integrations → Activity). */
  readonly connectedEvents: ConnectedEvents;
  readonly fileUploads: FileUploads;
  readonly integrationWebhooks: IntegrationWebhooks;
  readonly sshKeys: SshKeys;
  readonly e2e: E2eStore;
  /** Row and field rules of databases. */
  readonly databaseRules: DatabaseRulesStore;

  constructor(connectionString: string, options: { max?: number } = {}) {
    this.pool = new pg.Pool({ connectionString, max: options.max ?? 10 });
    // A dropped connection must not crash the server; the pool replaces it.
    this.pool.on('error', () => {});
    this.accounts = new Accounts(this.pool);
    this.search = new SearchIndex(this.pool);
    this.teams = new Teams(this.pool);
    this.scopes = new Scopes(this.pool);
    this.notifications = new Notifications(this.pool);
    this.accessRequests = new AccessRequests(this.pool);
    this.pages = new Pages(this.pool);
    this.jobs = new Jobs(this.pool);
    this.formLinks = new FormLinks(this.pool);
    this.shareLinks = new ShareLinks(this.pool);
    this.automationSecrets = new AutomationSecrets(this.pool);
    this.integrations = new Integrations(this.pool);
    this.agents = new Agents(this.pool);
    this.plugins = new Plugins(this.pool);
    this.mailAccounts = new MailAccounts(this.pool);
    this.connectedEvents = new ConnectedEvents(this.pool);
    this.fileUploads = new FileUploads(this.pool);
    this.integrationWebhooks = new IntegrationWebhooks(this.pool);
    this.sshKeys = new SshKeys(this.pool);
    this.e2e = new E2eStore(this.pool);
    this.databaseRules = new DatabaseRulesStore(this.pool);
  }

  migrate(): Promise<number> {
    return migrate(this.pool);
  }

  async close(): Promise<void> {
    await this.pool.end();
  }

  /** Run `fn` in one transaction. */
  async transaction<T>(fn: (client: pg.PoolClient) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const result = await fn(client);
      await client.query('COMMIT');
      return result;
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      throw error;
    } finally {
      client.release();
    }
  }

  // --- Workspaces -------------------------------------------------------------------

  /**
   * A new workspace, with its first scope (holding the workspace doc, where pages go by
   * default): a teamspace every member can edit, or the owner's private pages (a
   * workspace uploaded from a desktop: nothing shows to people invited later until it's
   * shared).
   */
  async createWorkspace(
    name: string,
    ownerId: string | null,
    options: { firstScope?: 'teamspace' | 'private' } = {},
  ): Promise<Workspace> {
    const id = randomUUID();
    const kind = options.firstScope ?? 'teamspace';
    return this.transaction(async (client) => {
      const { rows } = await client.query<{ id: string; name: string; created_at: Date }>(
        'INSERT INTO workspaces (id, name, created_by) VALUES ($1, $2, $3) RETURNING id, name, created_at',
        [id, name, ownerId],
      );
      if (ownerId) {
        await client.query(
          `INSERT INTO workspace_members (workspace_id, user_id, role) VALUES ($1, $2, 'owner')`,
          [id, ownerId],
        );
      }
      const scopeId = randomUUID();
      await client.query(
        `INSERT INTO scopes (id, workspace_id, kind, name, tree_doc, owner_id)
         VALUES ($1, $2, $3, $4, 'workspace', $5)`,
        [
          scopeId,
          id,
          kind,
          kind === 'private' ? 'Private' : name,
          kind === 'private' ? ownerId : null,
        ],
      );
      if (ownerId) {
        await client.query(
          `INSERT INTO scope_access (scope_id, principal, role) VALUES ($1, $2, 'full')`,
          [scopeId, `user:${ownerId}`],
        );
      }
      if (kind === 'teamspace') {
        await client.query(
          `INSERT INTO scope_access (scope_id, principal, role) VALUES ($1, 'workspace', 'edit')`,
          [scopeId],
        );
      }
      await client.query(
        `INSERT INTO doc_scopes (workspace_id, doc_id, scope_id) VALUES ($1, 'workspace', $2)`,
        [id, scopeId],
      );
      await client.query('UPDATE workspaces SET default_scope_id = $2 WHERE id = $1', [
        id,
        scopeId,
      ]);
      const row = rows[0]!;
      return { id: row.id, name: row.name, createdAt: row.created_at };
    });
  }

  async getWorkspace(id: string): Promise<Workspace | null> {
    const { rows } = await this.pool.query<{ id: string; name: string; created_at: Date }>(
      'SELECT id, name, created_at FROM workspaces WHERE id = $1',
      [id],
    );
    const row = rows[0];
    return row ? { id: row.id, name: row.name, createdAt: row.created_at } : null;
  }

  async renameWorkspace(id: string, name: string): Promise<void> {
    await this.pool.query('UPDATE workspaces SET name = $2 WHERE id = $1', [id, name]);
  }

  /** The workspace's owner's name (the first owner), shown to teammates who join it. */
  async workspaceOwner(id: string): Promise<string | null> {
    const { rows } = await this.pool.query<{ owner: string | null }>(
      `SELECT ${OWNER} AS owner FROM workspaces w WHERE w.id = $1`,
      [id],
    );
    return rows[0]?.owner ?? null;
  }

  /** The workspaces a user belongs to, with their role (and whose each is). */
  async workspacesOf(
    userId: string,
  ): Promise<(Workspace & Membership & { owner: string | null })[]> {
    const { rows } = await this.pool.query<{
      id: string;
      name: string;
      created_at: Date;
      role: MemberRole;
      access: MemberAccess;
      owner: string | null;
    }>(
      `SELECT w.id, w.name, w.created_at, m.role, m.access, ${OWNER} AS owner FROM workspaces w
       JOIN workspace_members m ON m.workspace_id = w.id
       WHERE m.user_id = $1 ORDER BY w.created_at`,
      [userId],
    );
    return rows.map((r) => ({
      id: r.id,
      name: r.name,
      createdAt: r.created_at,
      role: r.role,
      access: r.access,
      owner: r.owner,
    }));
  }

  async membership(workspaceId: string, userId: string): Promise<Membership | null> {
    const { rows } = await this.pool.query<Membership>(
      'SELECT role, access FROM workspace_members WHERE workspace_id = $1 AND user_id = $2',
      [workspaceId, userId],
    );
    return rows[0] ? { role: rows[0].role, access: rows[0].access } : null;
  }

  async roleOf(workspaceId: string, userId: string): Promise<MemberRole | null> {
    const { rows } = await this.pool.query<{ role: MemberRole }>(
      'SELECT role FROM workspace_members WHERE workspace_id = $1 AND user_id = $2',
      [workspaceId, userId],
    );
    return rows[0]?.role ?? null;
  }

  // --- The update log ----------------------------------------------------------------

  /**
   * Append updates (in order) and return their seqs. The workspace row is locked while
   * seqs are handed out, so concurrent appends get distinct, gapless, ordered numbers.
   */
  async appendUpdates(workspaceId: string, updates: readonly NewUpdate[]): Promise<number[]> {
    if (updates.length === 0) return [];
    return this.transaction(async (client) => {
      // Which docs are in encrypted scopes, and those scopes' epochs. FOR SHARE: a rotation
      // (which raises the epoch) waits for this append, or this append sees the new epoch.
      const { rows: placed } = await client.query<{ doc_id: string; epoch: number }>(
        `SELECT ds.doc_id, s.epoch FROM doc_scopes ds JOIN scopes s ON s.id = ds.scope_id
         WHERE ds.workspace_id = $1 AND ds.doc_id = ANY($2::text[]) AND s.encrypted
         FOR SHARE OF s`,
        [workspaceId, [...new Set(updates.map((u) => u.docId))]],
      );
      const epochs = new Map(placed.map((r) => [r.doc_id, r.epoch]));
      for (const u of updates) {
        const epoch = epochs.get(u.docId);
        if (epoch === undefined && u.sealedEpoch !== undefined) {
          throw new SealedMismatchError(
            u.docId,
            'A sealed update for a doc outside encrypted scopes',
          );
        }
        if (epoch !== undefined && u.sealedEpoch === undefined) {
          throw new SealedMismatchError(u.docId, 'A plain update for a doc of an encrypted scope');
        }
        if (epoch !== undefined && u.sealedEpoch !== epoch) {
          throw new SealedMismatchError(
            u.docId,
            `Sealed under epoch ${u.sealedEpoch}, not ${epoch}`,
          );
        }
      }
      const { rows } = await client.query<{ last_seq: number }>(
        'UPDATE workspaces SET last_seq = last_seq + $2 WHERE id = $1 RETURNING last_seq',
        [workspaceId, updates.length],
      );
      if (!rows[0]) throw new Error(`Unknown workspace ${workspaceId}`);
      const first = rows[0].last_seq - updates.length + 1;
      const seqs = updates.map((_, i) => first + i);
      const plain = updates
        .map((u, i) => ({ u, seq: seqs[i]! }))
        .filter((x) => x.u.sealedEpoch === undefined);
      const sealed = updates
        .map((u, i) => ({ u, seq: seqs[i]! }))
        .filter((x) => x.u.sealedEpoch !== undefined);
      if (plain.length > 0) {
        await client.query(
          `INSERT INTO doc_updates (workspace_id, seq, doc_id, data, device_id, user_id)
           SELECT $1, * FROM unnest($2::bigint[], $3::text[], $4::bytea[], $5::text[], $6::uuid[])`,
          [
            workspaceId,
            plain.map((x) => x.seq),
            plain.map((x) => x.u.docId),
            plain.map((x) => Buffer.from(x.u.data)),
            plain.map((x) => x.u.deviceId ?? null),
            plain.map((x) => x.u.userId ?? null),
          ],
        );
      }
      if (sealed.length > 0) {
        await client.query(
          `INSERT INTO sealed_updates (workspace_id, seq, doc_id, data, epoch, device_id, user_id)
           SELECT $1, * FROM unnest($2::bigint[], $3::text[], $4::bytea[], $5::int[], $6::text[],
             $7::uuid[])`,
          [
            workspaceId,
            sealed.map((x) => x.seq),
            sealed.map((x) => x.u.docId),
            sealed.map((x) => Buffer.from(x.u.data)),
            sealed.map((x) => x.u.sealedEpoch),
            sealed.map((x) => x.u.deviceId ?? null),
            sealed.map((x) => x.u.userId ?? null),
          ],
        );
      }
      return seqs;
    });
  }

  /**
   * The whole log after `cursor` for syncing devices: plain and sealed updates, in order.
   * Everything else on the server reads `updatesSince`, which has the plain ones only.
   */
  async logSince(workspaceId: string, cursor: number, limit = 500): Promise<LoggedUpdate[]> {
    const { rows } = await this.pool.query<{
      seq: number;
      doc_id: string;
      data: Buffer;
      device_id: string | null;
      user_id: string | null;
      sealed: boolean;
    }>(
      `(SELECT seq, doc_id, data, device_id, user_id, false AS sealed FROM doc_updates
        WHERE workspace_id = $1 AND seq > $2 ORDER BY seq LIMIT $3)
       UNION ALL
       (SELECT seq, doc_id, data, device_id, user_id, true AS sealed FROM sealed_updates
        WHERE workspace_id = $1 AND seq > $2 ORDER BY seq LIMIT $3)
       ORDER BY seq LIMIT $3`,
      [workspaceId, cursor, limit],
    );
    return rows.map((r) => ({
      seq: Number(r.seq),
      docId: r.doc_id,
      data: toBytes(r.data),
      deviceId: r.device_id,
      userId: r.user_id,
      ...(r.sealed ? { sealed: true } : {}),
    }));
  }

  /** A sealed doc's stored updates, oldest first (the server can't merge them). */
  async sealedRows(workspaceId: string, docId: string): Promise<Uint8Array[]> {
    const { rows } = await this.pool.query<{ data: Buffer }>(
      'SELECT data FROM sealed_updates WHERE workspace_id = $1 AND doc_id = $2 ORDER BY seq',
      [workspaceId, docId],
    );
    return rows.map((r) => toBytes(r.data));
  }

  /** How many sealed updates a doc has, and the newest seq (for a member's compaction). */
  async sealedCount(workspaceId: string, docId: string): Promise<{ count: number; last: number }> {
    const { rows } = await this.pool.query<{ count: string; last: string | null }>(
      'SELECT count(*) AS count, max(seq) AS last FROM sealed_updates WHERE workspace_id = $1 AND doc_id = $2',
      [workspaceId, docId],
    );
    return { count: Number(rows[0]?.count ?? 0), last: Number(rows[0]?.last ?? 0) };
  }

  /**
   * A member's compaction of a sealed doc: `snapshot` (their sealed merge of everything up
   * to `upTo`, under the current epoch) replaces those rows, under a new seq. The server
   * checked the snapshot's signature and binding; it can't check what's inside, so only a
   * member with write access may do this.
   */
  async compactSealed(
    workspaceId: string,
    docId: string,
    upTo: number,
    snapshot: NewUpdate & { sealedEpoch: number },
  ): Promise<number | null> {
    return this.transaction(async (client) => {
      await client.query('SELECT last_seq FROM workspaces WHERE id = $1 FOR UPDATE', [workspaceId]);
      const { rows: scope } = await client.query<{ epoch: number }>(
        `SELECT s.epoch FROM doc_scopes ds JOIN scopes s ON s.id = ds.scope_id
         WHERE ds.workspace_id = $1 AND ds.doc_id = $2 AND s.encrypted FOR SHARE OF s`,
        [workspaceId, docId],
      );
      if (!scope[0]) throw new SealedMismatchError(docId, 'Not a doc of an encrypted scope');
      if (scope[0].epoch !== snapshot.sealedEpoch) {
        throw new SealedMismatchError(
          docId,
          `Sealed under epoch ${snapshot.sealedEpoch}, not ${scope[0].epoch}`,
        );
      }
      const { rowCount } = await client.query(
        'DELETE FROM sealed_updates WHERE workspace_id = $1 AND doc_id = $2 AND seq <= $3',
        [workspaceId, docId, upTo],
      );
      if (!rowCount) return null;
      const { rows: next } = await client.query<{ last_seq: number }>(
        'UPDATE workspaces SET last_seq = last_seq + 1 WHERE id = $1 RETURNING last_seq',
        [workspaceId],
      );
      const seq = next[0]!.last_seq;
      await client.query(
        `INSERT INTO sealed_updates (workspace_id, seq, doc_id, data, epoch, device_id, user_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [
          workspaceId,
          seq,
          docId,
          Buffer.from(snapshot.data),
          snapshot.sealedEpoch,
          snapshot.deviceId ?? null,
          snapshot.userId ?? null,
        ],
      );
      return seq;
    });
  }

  /** Updates stored after `cursor`, oldest first (at most `limit`). */
  async updatesSince(workspaceId: string, cursor: number, limit = 500): Promise<LoggedUpdate[]> {
    const { rows } = await this.pool.query<{
      seq: number;
      doc_id: string;
      data: Buffer;
      device_id: string | null;
      user_id: string | null;
    }>(
      `SELECT seq, doc_id, data, device_id, user_id FROM doc_updates
       WHERE workspace_id = $1 AND seq > $2 ORDER BY seq LIMIT $3`,
      [workspaceId, cursor, limit],
    );
    return rows.map((r) => ({
      seq: r.seq,
      docId: r.doc_id,
      data: toBytes(r.data),
      deviceId: r.device_id,
      userId: r.user_id,
    }));
  }

  /** The newest seq of a workspace (0 when nothing is stored). */
  async latestSeq(workspaceId: string): Promise<number> {
    const { rows } = await this.pool.query<{ last_seq: number }>(
      'SELECT last_seq FROM workspaces WHERE id = $1',
      [workspaceId],
    );
    return rows[0]?.last_seq ?? 0;
  }

  /** A doc's full state (all its updates merged), or null if nothing is stored. */
  async docState(workspaceId: string, docId: string): Promise<Uint8Array | null> {
    const { rows } = await this.pool.query<{ data: Buffer }>(
      'SELECT data FROM doc_updates WHERE workspace_id = $1 AND doc_id = $2 ORDER BY seq',
      [workspaceId, docId],
    );
    if (rows.length === 0) return null;
    return Y.mergeUpdates(rows.map((r) => toBytes(r.data)));
  }

  /** A doc as it was at log position `seq` (its updates up to it merged), or null. */
  async docStateAt(workspaceId: string, docId: string, seq: number): Promise<Uint8Array | null> {
    const { rows } = await this.pool.query<{ data: Buffer }>(
      `SELECT data FROM doc_updates WHERE workspace_id = $1 AND doc_id = $2 AND seq <= $3
       ORDER BY seq`,
      [workspaceId, docId, seq],
    );
    if (rows.length === 0) return null;
    return Y.mergeUpdates(rows.map((r) => toBytes(r.data)));
  }

  /** Forget docs entirely (their updates go from the log). Returns how many rows went. */
  async deleteDocs(workspaceId: string, docIds: readonly string[]): Promise<number> {
    if (docIds.length === 0) return 0;
    const { rowCount } = await this.pool.query(
      'DELETE FROM doc_updates WHERE workspace_id = $1 AND doc_id = ANY($2::text[])',
      [workspaceId, docIds],
    );
    const { rowCount: sealed } = await this.pool.query(
      'DELETE FROM sealed_updates WHERE workspace_id = $1 AND doc_id = ANY($2::text[])',
      [workspaceId, docIds],
    );
    return (rowCount ?? 0) + (sealed ?? 0);
  }

  /** Stored docs whose ids start with `prefix`. */
  async docIdsWithPrefix(workspaceId: string, prefix: string): Promise<string[]> {
    const { rows } = await this.pool.query<{ doc_id: string }>(
      `SELECT DISTINCT doc_id FROM doc_updates WHERE workspace_id = $1 AND starts_with(doc_id, $2)`,
      [workspaceId, prefix],
    );
    return rows.map((r) => r.doc_id);
  }

  /** Docs with more than `threshold` stored updates (candidates for compaction). */
  async docsToCompact(workspaceId: string, threshold: number): Promise<string[]> {
    const { rows } = await this.pool.query<{ doc_id: string }>(
      `SELECT doc_id FROM doc_updates WHERE workspace_id = $1
       GROUP BY doc_id HAVING count(*) > $2`,
      [workspaceId, threshold],
    );
    return rows.map((r) => r.doc_id);
  }

  /**
   * Replace a doc's updates with one merged update under a new seq. Devices that had seen
   * some of the old ones get the merged state again (harmless: Yjs ignores what it has);
   * devices behind still get everything. Returns the new seq, or null if nothing changed.
   */
  async compactDoc(workspaceId: string, docId: string): Promise<number | null> {
    return this.transaction(async (client) => {
      // Lock the counter first: no append can slip in between reading and replacing.
      await client.query('SELECT last_seq FROM workspaces WHERE id = $1 FOR UPDATE', [workspaceId]);
      const { rows } = await client.query<{ seq: number; data: Buffer }>(
        'SELECT seq, data FROM doc_updates WHERE workspace_id = $1 AND doc_id = $2 ORDER BY seq',
        [workspaceId, docId],
      );
      if (rows.length < 2) return null;
      const merged = Y.mergeUpdates(rows.map((r) => toBytes(r.data)));
      const { rows: next } = await client.query<{ last_seq: number }>(
        'UPDATE workspaces SET last_seq = last_seq + 1 WHERE id = $1 RETURNING last_seq',
        [workspaceId],
      );
      const seq = next[0]!.last_seq;
      await client.query(
        'DELETE FROM doc_updates WHERE workspace_id = $1 AND doc_id = $2 AND seq = ANY($3::bigint[])',
        [workspaceId, docId, rows.map((r) => r.seq)],
      );
      await client.query(
        'INSERT INTO doc_updates (workspace_id, seq, doc_id, data) VALUES ($1, $2, $3, $4)',
        [workspaceId, seq, docId, Buffer.from(merged)],
      );
      return seq;
    });
  }

  // --- Files -------------------------------------------------------------------------

  async putFile(workspaceId: string, file: FileMeta, uploadedBy: string | null): Promise<void> {
    await this.pool.query(
      `INSERT INTO files (workspace_id, id, name, mime, size, uploaded_by)
       VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT (workspace_id, id) DO NOTHING`,
      [workspaceId, file.id, file.name, file.mime, file.size, uploadedBy],
    );
  }

  async getFile(workspaceId: string, id: string): Promise<FileMeta | null> {
    const { rows } = await this.pool.query<FileMeta>(
      'SELECT id, name, mime, size FROM files WHERE workspace_id = $1 AND id = $2',
      [workspaceId, id],
    );
    return rows[0] ?? null;
  }

  /** Who uploaded a stored file (null: unknown, or the account is gone). */
  async fileUploader(workspaceId: string, id: string): Promise<string | null> {
    const { rows } = await this.pool.query<{ uploaded_by: string | null }>(
      'SELECT uploaded_by FROM files WHERE workspace_id = $1 AND id = $2',
      [workspaceId, id],
    );
    return rows[0]?.uploaded_by ?? null;
  }

  /** The attachments a doc shows now (their content hashes), as the indexer read them. */
  async setDocFiles(workspaceId: string, docId: string, hashes: readonly string[]) {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('DELETE FROM doc_files WHERE workspace_id = $1 AND doc_id = $2', [
        workspaceId,
        docId,
      ]);
      if (hashes.length > 0) {
        await client.query(
          `INSERT INTO doc_files (workspace_id, doc_id, file_hash)
           SELECT $1, $2, h FROM unnest($3::text[]) AS h ON CONFLICT DO NOTHING`,
          [workspaceId, docId, [...new Set(hashes)]],
        );
      }
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  /** The docs that show an attachment (by its content hash). */
  async docsWithFile(workspaceId: string, hash: string): Promise<string[]> {
    const { rows } = await this.pool.query<{ doc_id: string }>(
      'SELECT doc_id FROM doc_files WHERE workspace_id = $1 AND file_hash = $2',
      [workspaceId, hash],
    );
    return rows.map((r) => r.doc_id);
  }

  /** Bytes of attachments stored for a workspace. */
  async storageUsed(workspaceId: string): Promise<number> {
    const { rows } = await this.pool.query<{ total: string | null }>(
      'SELECT sum(size)::text AS total FROM files WHERE workspace_id = $1',
      [workspaceId],
    );
    return Number(rows[0]?.total ?? 0);
  }
}
