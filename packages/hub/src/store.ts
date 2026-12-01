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
`;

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
    const docs = this.db
      .prepare(
        `SELECT doc_id FROM updates WHERE workspace_id = ?
         GROUP BY doc_id HAVING count(*) >= ?`,
      )
      .all(workspaceId, minRows) as { doc_id: string }[];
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
            'INSERT INTO updates (workspace_id, seq, doc_id, data, device_id) VALUES (?, ?, ?, ?, NULL)',
          )
          .run(workspaceId, last, docId, state);
        this.db.prepare('UPDATE workspaces SET last_seq = ? WHERE id = ?').run(last, workspaceId);
      });
    }
    return docs.length;
  }

  // --- Attachments (their bytes are files on disk) -----------------------------------------

  file(workspaceId: string, id: string): HubFileInfo | null {
    const row = this.db
      .prepare('SELECT id, name, mime, size FROM files WHERE workspace_id = ? AND id = ?')
      .get(workspaceId, id) as HubFileInfo | undefined;
    return row ?? null;
  }

  addFile(workspaceId: string, file: HubFileInfo): void {
    this.db
      .prepare(
        `INSERT INTO files (workspace_id, id, name, mime, size) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT (workspace_id, id) DO UPDATE SET name = excluded.name, mime = excluded.mime,
           size = excluded.size`,
      )
      .run(workspaceId, file.id, file.name, file.mime, file.size);
  }
}
