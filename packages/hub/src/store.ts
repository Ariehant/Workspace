/**
 * The hub's store (node:sqlite): each workspace's update log, as `SyncHub` needs it (a
 * gapless `seq` per workspace, like the server's), and its attachments' details.
 */
import { DatabaseSync } from 'node:sqlite';
import type { LogStore, LoggedRow, NewRow } from '@workspace/sync';
import * as Y from 'yjs';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS workspaces (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL DEFAULT '',
  last_seq INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS updates (
  workspace_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  doc_id TEXT NOT NULL,
  data BLOB NOT NULL,
  device_id TEXT,
  PRIMARY KEY (workspace_id, seq)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS updates_doc ON updates (workspace_id, doc_id, seq);
CREATE TABLE IF NOT EXISTS files (
  workspace_id TEXT NOT NULL,
  id TEXT NOT NULL,
  name TEXT NOT NULL,
  mime TEXT NOT NULL,
  size INTEGER NOT NULL,
  PRIMARY KEY (workspace_id, id)
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
) WITHOUT ROWID;
-- Sealed updates from the server with no key here yet (encrypted teamspaces): opened and
-- moved into the log once a key arrives.
CREATE TABLE IF NOT EXISTS sealed_inbox (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  workspace_id TEXT NOT NULL,
  doc_id TEXT NOT NULL,
  data BLOB NOT NULL
);
CREATE INDEX IF NOT EXISTS sealed_inbox_ws ON sealed_inbox (workspace_id, id);
CREATE TABLE IF NOT EXISTS doc_scopes (
  workspace_id TEXT NOT NULL,
  doc_id TEXT NOT NULL,
  scope TEXT NOT NULL,
  PRIMARY KEY (workspace_id, doc_id)
) WITHOUT ROWID;
`;

/** Columns added after the first version: [table, column, definition]. */
const COLUMNS: [string, string, string][] = [
  // The server this workspace syncs with (its address; the token is never stored).
  ['workspaces', 'upstream', 'TEXT'],
  // The server's log, read up to here; this hub's, sent up to here.
  ['workspaces', 'upstream_cursor', 'INTEGER NOT NULL DEFAULT 0'],
  ['workspaces', 'pushed_seq', 'INTEGER NOT NULL DEFAULT 0'],
  ['workspaces', 'last_synced_at', 'INTEGER'],
  // The server's `access` scopes, for the apps on this computer (JSON).
  ['workspaces', 'scopes', 'TEXT'],
  ['files', 'uploaded', 'INTEGER NOT NULL DEFAULT 0'],
  // When it was added here: files go to the server oldest first.
  ['files', 'added_at', 'INTEGER NOT NULL DEFAULT 0'],
];

/** The device the server's rows are stored as (`SyncHub.appendFromServer`). */
const FROM_SERVER = 'server';

export interface UpstreamState {
  server: string | null;
  cursor: number;
  pushedSeq: number;
  lastSyncedAt: number | null;
  scopes: unknown[] | null;
}

export interface HubWorkspace {
  id: string;
  name: string;
  latest: number;
}

export interface HubFileInfo {
  id: string;
  name: string;
  mime: string;
  size: number;
}

export class HubStore implements LogStore {
  readonly db: DatabaseSync;

  constructor(path: string) {
    this.db = new DatabaseSync(path);
    this.db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;');
    this.db.exec(SCHEMA);
    for (const [table, column, definition] of COLUMNS) {
      const has = (this.db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).some(
        (c) => c.name === column,
      );
      if (!has) this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
    }
  }

  close(): void {
    this.db.close();
  }

  private transaction<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  /** Add a workspace (or rename it); a new one starts with an empty log. */
  ensureWorkspace(id: string, name = ''): void {
    this.db
      .prepare(
        `INSERT INTO workspaces (id, name, created_at) VALUES (?, ?, ?)
         ON CONFLICT (id) DO UPDATE SET name = CASE WHEN excluded.name = '' THEN name ELSE excluded.name END`,
      )
      .run(id, name, Date.now());
  }

  /** A hub setting (JSON), e.g. whether AI apps on this computer may connect. */
  setting<T>(key: string, fallback: T): T {
    const row = this.db.prepare('SELECT value FROM settings WHERE key = ?').get(key) as
      { value: string } | undefined;
    return row ? (JSON.parse(row.value) as T) : fallback;
  }

  setSetting(key: string, value: unknown): void {
    this.db
      .prepare(
        'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value',
      )
      .run(key, JSON.stringify(value));
  }

  hasWorkspace(id: string): boolean {
    return !!this.db.prepare('SELECT 1 FROM workspaces WHERE id = ?').get(id);
  }

  workspaces(): HubWorkspace[] {
    return (
      this.db.prepare('SELECT id, name, last_seq FROM workspaces ORDER BY created_at').all() as {
        id: string;
        name: string;
        last_seq: number;
      }[]
    ).map((r) => ({ id: r.id, name: r.name, latest: r.last_seq }));
  }

  // --- LogStore ------------------------------------------------------------------------

  async append(workspaceId: string, updates: NewRow[]): Promise<number[]> {
    return this.appendSync(workspaceId, updates);
  }

  appendSync(workspaceId: string, updates: NewRow[]): number[] {
    if (updates.length === 0) return [];
    return this.transaction(() => {
      const row = this.db
        .prepare('SELECT last_seq FROM workspaces WHERE id = ?')
        .get(workspaceId) as { last_seq: number } | undefined;
      if (!row) throw new Error(`No workspace ${workspaceId} on this hub`);
      const insert = this.db.prepare(
        'INSERT INTO updates (workspace_id, seq, doc_id, data, device_id) VALUES (?, ?, ?, ?, ?)',
      );
      let seq = row.last_seq;
      const seqs = updates.map((u) => {
        seq += 1;
        insert.run(workspaceId, seq, u.docId, u.data, u.deviceId);
        return seq;
      });
      this.db.prepare('UPDATE workspaces SET last_seq = ? WHERE id = ?').run(seq, workspaceId);
      return seqs;
    });
  }

  async since(workspaceId: string, cursor: number, limit: number): Promise<LoggedRow[]> {
    return (
      this.db
        .prepare(
          `SELECT seq, doc_id, data, device_id FROM updates
           WHERE workspace_id = ? AND seq > ? ORDER BY seq LIMIT ?`,
        )
        .all(workspaceId, cursor, limit) as {
        seq: number;
        doc_id: string;
        data: Uint8Array;
        device_id: string | null;
      }[]
    ).map((r) => ({ seq: r.seq, docId: r.doc_id, data: r.data, deviceId: r.device_id }));
  }

  async latest(workspaceId: string): Promise<number> {
    return this.latestSync(workspaceId);
  }

  latestSync(workspaceId: string): number {
    const row = this.db.prepare('SELECT last_seq FROM workspaces WHERE id = ?').get(workspaceId) as
      { last_seq: number } | undefined;
    return row?.last_seq ?? 0;
  }

  async docState(workspaceId: string, docId: string): Promise<Uint8Array | null> {
    return this.docStateSync(workspaceId, docId);
  }

  docStateSync(workspaceId: string, docId: string): Uint8Array | null {
    const rows = this.db
      .prepare('SELECT data FROM updates WHERE workspace_id = ? AND doc_id = ? ORDER BY seq')
      .all(workspaceId, docId) as { data: Uint8Array }[];
    if (rows.length === 0) return null;
    return rows.length === 1 ? rows[0]!.data : Y.mergeUpdates(rows.map((r) => r.data));
  }

  /** Doc ids in a workspace's log. */
  docIds(workspaceId: string): string[] {
    return (
      this.db
        .prepare('SELECT DISTINCT doc_id FROM updates WHERE workspace_id = ?')
        .all(workspaceId) as { doc_id: string }[]
    ).map((r) => r.doc_id);
  }

  /**
   * Merge the docs with at least `minRows` rows into one row each, under new seqs (as the
   * server compacts). Connections behind read the merged rows; tell the `SyncHub` after.
   */
  compact(workspaceId: string, minRows = 50): number {
    // A workspace synced with a server: only docs whose rows are all there (merged, they're
    // stored as from the server, so they aren't sent up again).
    const upstream = this.upstream(workspaceId);
    const synced = upstream.server !== null;
    const docs = this.db
      .prepare(
        `SELECT doc_id FROM updates WHERE workspace_id = ?
         GROUP BY doc_id HAVING count(*) >= ?
           AND (? = 0 OR sum(seq > ? AND (device_id IS NULL OR device_id <> ?)) = 0)`,
      )
      .all(workspaceId, minRows, synced ? 1 : 0, upstream.pushedSeq, FROM_SERVER) as {
      doc_id: string;
    }[];
    for (const { doc_id: docId } of docs) {
      this.transaction(() => {
        const state = this.docStateSync(workspaceId, docId);
        if (!state) return;
        const last = this.latestSync(workspaceId) + 1;
        this.db
          .prepare('DELETE FROM updates WHERE workspace_id = ? AND doc_id = ?')
          .run(workspaceId, docId);
        this.db
          .prepare(
            'INSERT INTO updates (workspace_id, seq, doc_id, data, device_id) VALUES (?, ?, ?, ?, ?)',
          )
          .run(workspaceId, last, docId, state, synced ? FROM_SERVER : null);
        this.db.prepare('UPDATE workspaces SET last_seq = ? WHERE id = ?').run(last, workspaceId);
      });
    }
    return docs.length;
  }

  /**
   * Replace what this log has of a doc with the server's copy (after the server refused
   * changes to it): one row, as from the server, under a new seq. The refused rows go, sent
   * or not. Tell the `SyncHub` after.
   */
  replaceDoc(workspaceId: string, docId: string, state: Uint8Array): void {
    this.transaction(() => {
      const last = this.latestSync(workspaceId) + 1;
      this.db
        .prepare('DELETE FROM updates WHERE workspace_id = ? AND doc_id = ?')
        .run(workspaceId, docId);
      this.db
        .prepare(
          'INSERT INTO updates (workspace_id, seq, doc_id, data, device_id) VALUES (?, ?, ?, ?, ?)',
        )
        .run(workspaceId, last, docId, state, FROM_SERVER);
      this.db.prepare('UPDATE workspaces SET last_seq = ? WHERE id = ?').run(last, workspaceId);
    });
  }

  /** Forget docs (the server took them away): an app that connects later doesn't get them. */
  dropDocs(workspaceId: string, docIds: readonly string[]): void {
    if (docIds.length === 0) return;
    this.transaction(() => {
      const drop = this.db.prepare('DELETE FROM updates WHERE workspace_id = ? AND doc_id = ?');
      const dropLocked = this.db.prepare(
        'DELETE FROM sealed_inbox WHERE workspace_id = ? AND doc_id = ?',
      );
      for (const docId of docIds) {
        drop.run(workspaceId, docId);
        dropLocked.run(workspaceId, docId);
      }
    });
  }

  // --- The server this workspace syncs with (on "Sync now") -----------------------------------

  upstream(workspaceId: string): UpstreamState {
    const row = this.db
      .prepare(
        'SELECT upstream, upstream_cursor, pushed_seq, last_synced_at, scopes FROM workspaces WHERE id = ?',
      )
      .get(workspaceId) as
      | {
          upstream: string | null;
          upstream_cursor: number;
          pushed_seq: number;
          last_synced_at: number | null;
          scopes: string | null;
        }
      | undefined;
    return {
      server: row?.upstream ?? null,
      cursor: row?.upstream_cursor ?? 0,
      pushedSeq: row?.pushed_seq ?? 0,
      lastSyncedAt: row?.last_synced_at ?? null,
      scopes: row?.scopes ? (JSON.parse(row.scopes) as unknown[]) : null,
    };
  }

  /** Sync with `server` (another server than before: start over there, from nothing sent). */
  setUpstream(workspaceId: string, server: string): void {
    const current = this.upstream(workspaceId);
    if (current.server === server) return;
    this.db
      .prepare(
        `UPDATE workspaces SET upstream = ?, upstream_cursor = 0, pushed_seq = 0,
           last_synced_at = NULL, scopes = NULL WHERE id = ?`,
      )
      .run(server, workspaceId);
    this.db.prepare('UPDATE files SET uploaded = 0 WHERE workspace_id = ?').run(workspaceId);
  }

  setUpstreamCursor(workspaceId: string, cursor: number): void {
    this.db
      .prepare('UPDATE workspaces SET upstream_cursor = ? WHERE id = ?')
      .run(cursor, workspaceId);
  }

  /** Rows up to `seq` reached the server. */
  setPushed(workspaceId: string, seq: number): void {
    this.db
      .prepare('UPDATE workspaces SET pushed_seq = max(pushed_seq, ?) WHERE id = ?')
      .run(seq, workspaceId);
  }

  setSynced(workspaceId: string, at: number): void {
    this.db.prepare('UPDATE workspaces SET last_synced_at = ? WHERE id = ?').run(at, workspaceId);
  }

  setScopes(workspaceId: string, scopes: unknown[]): void {
    this.db
      .prepare('UPDATE workspaces SET scopes = ? WHERE id = ?')
      .run(JSON.stringify(scopes), workspaceId);
  }

  /** Rows made on this computer that the server doesn't have yet, oldest first. */
  unsent(workspaceId: string, limit: number): LoggedRow[] {
    const { pushedSeq } = this.upstream(workspaceId);
    return (
      this.db
        .prepare(
          `SELECT seq, doc_id, data, device_id FROM updates
           WHERE workspace_id = ? AND seq > ? AND (device_id IS NULL OR device_id <> ?)
           ORDER BY seq LIMIT ?`,
        )
        .all(workspaceId, pushedSeq, FROM_SERVER, limit) as {
        seq: number;
        doc_id: string;
        data: Uint8Array;
        device_id: string | null;
      }[]
    ).map((r) => ({ seq: r.seq, docId: r.doc_id, data: r.data, deviceId: r.device_id }));
  }

  /** How many rows made here the server doesn't have yet (from `fromSeq` on, if given). */
  unsentCount(workspaceId: string, fromSeq = 0): number {
    const { pushedSeq } = this.upstream(workspaceId);
    const row = this.db
      .prepare(
        `SELECT count(*) AS n FROM updates
         WHERE workspace_id = ? AND seq > ? AND (device_id IS NULL OR device_id <> ?)`,
      )
      .get(workspaceId, Math.max(pushedSeq, fromSeq - 1), FROM_SERVER) as { n: number };
    return row.n;
  }

  /** Some rows of the log, by seq (those still there). */
  rowsAt(
    workspaceId: string,
    seqs: readonly number[],
  ): { seq: number; docId: string; data: Uint8Array }[] {
    const get = this.db.prepare(
      'SELECT seq, doc_id, data FROM updates WHERE workspace_id = ? AND seq = ?',
    );
    const out: { seq: number; docId: string; data: Uint8Array }[] = [];
    for (const seq of seqs) {
      const row = get.get(workspaceId, seq) as
        { seq: number; doc_id: string; data: Uint8Array } | undefined;
      if (row) out.push({ seq: row.seq, docId: row.doc_id, data: row.data });
    }
    return out;
  }

  // --- Sealed updates with no key yet (encrypted teamspaces) ---------------------------------

  keepLocked(workspaceId: string, items: readonly { docId: string; data: Uint8Array }[]): void {
    if (items.length === 0) return;
    this.transaction(() => {
      const add = this.db.prepare(
        'INSERT INTO sealed_inbox (workspace_id, doc_id, data) VALUES (?, ?, ?)',
      );
      for (const item of items) add.run(workspaceId, item.docId, item.data);
    });
  }

  /** The oldest locked updates after `afterId`, at most `limit`. */
  locked(
    workspaceId: string,
    afterId: number,
    limit: number,
  ): { id: number; docId: string; data: Uint8Array }[] {
    return (
      this.db
        .prepare(
          `SELECT id, doc_id, data FROM sealed_inbox WHERE workspace_id = ? AND id > ?
           ORDER BY id LIMIT ?`,
        )
        .all(workspaceId, afterId, limit) as { id: number; doc_id: string; data: Uint8Array }[]
    ).map((r) => ({ id: r.id, docId: r.doc_id, data: r.data }));
  }

  dropLocked(workspaceId: string, ids: readonly number[]): void {
    if (ids.length === 0) return;
    this.transaction(() => {
      const drop = this.db.prepare('DELETE FROM sealed_inbox WHERE workspace_id = ? AND id = ?');
      for (const id of ids) drop.run(workspaceId, id);
    });
  }

  lockedCount(workspaceId: string): number {
    return (
      this.db
        .prepare('SELECT count(*) AS n FROM sealed_inbox WHERE workspace_id = ?')
        .get(workspaceId) as { n: number }
    ).n;
  }

  /** The scope an app named for a new doc (the server needs it to place the doc). */
  /** The docs placed in these scopes. */
  docsInScopes(workspaceId: string, scopes: readonly string[]): { docId: string; scope: string }[] {
    if (scopes.length === 0) return [];
    return (
      this.db
        .prepare(
          `SELECT doc_id, scope FROM doc_scopes WHERE workspace_id = ?
           AND scope IN (${scopes.map(() => '?').join(', ')})`,
        )
        .all(workspaceId, ...scopes) as { doc_id: string; scope: string }[]
    ).map((r) => ({ docId: r.doc_id, scope: r.scope }));
  }

  /** Record a doc's scope as its sealed updates prove it (signed by a member's device). */
  learnDocScope(workspaceId: string, docId: string, scope: string): void {
    this.db
      .prepare(
        `INSERT INTO doc_scopes (workspace_id, doc_id, scope) VALUES (?, ?, ?)
         ON CONFLICT (workspace_id, doc_id) DO UPDATE SET scope = excluded.scope`,
      )
      .run(workspaceId, docId, scope);
  }

  setDocScope(workspaceId: string, docId: string, scope: string): void {
    this.db
      .prepare(
        `INSERT INTO doc_scopes (workspace_id, doc_id, scope) VALUES (?, ?, ?)
         ON CONFLICT (workspace_id, doc_id) DO NOTHING`,
      )
      .run(workspaceId, docId, scope);
  }

  docScope(workspaceId: string, docId: string): string | null {
    const row = this.db
      .prepare('SELECT scope FROM doc_scopes WHERE workspace_id = ? AND doc_id = ?')
      .get(workspaceId, docId) as { scope: string } | undefined;
    return row?.scope ?? null;
  }

  // --- Attachments (their bytes are files on disk) -----------------------------------------

  file(workspaceId: string, id: string): HubFileInfo | null {
    const row = this.db
      .prepare('SELECT id, name, mime, size FROM files WHERE workspace_id = ? AND id = ?')
      .get(workspaceId, id) as HubFileInfo | undefined;
    return row ?? null;
  }

  /** Attachments the server may not have yet. */
  filesToUpload(workspaceId: string): HubFileInfo[] {
    return this.db
      .prepare(
        'SELECT id, name, mime, size FROM files WHERE workspace_id = ? AND uploaded = 0 ORDER BY added_at, id',
      )
      .all(workspaceId) as unknown as HubFileInfo[];
  }

  markUploaded(workspaceId: string, id: string): void {
    this.db
      .prepare('UPDATE files SET uploaded = 1 WHERE workspace_id = ? AND id = ?')
      .run(workspaceId, id);
  }

  addFile(workspaceId: string, file: HubFileInfo, uploaded = false): void {
    this.db
      .prepare(
        `INSERT INTO files (workspace_id, id, name, mime, size, uploaded, added_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (workspace_id, id) DO UPDATE SET name = excluded.name, mime = excluded.mime,
           size = excluded.size, uploaded = excluded.uploaded`,
      )
      .run(workspaceId, file.id, file.name, file.mime, file.size, uploaded ? 1 : 0, Date.now());
  }
}
