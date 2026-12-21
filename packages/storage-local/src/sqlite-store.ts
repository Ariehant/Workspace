import { DatabaseSync, type StatementSync } from 'node:sqlite';
import { hasSearchFilters, type SearchOptions } from '@workspace/core';

/**
 * Local persistence for one workspace, in a single SQLite file.
 *
 * Uses Node's built-in `node:sqlite` (bundled with Electron), so there is no native
 * module to rebuild per Electron version or CPU architecture.
 *
 * - `doc_updates`: append-only log of Yjs updates per document; compacted on load.
 * - `pages` + `page_fts`: a query index derived from the Yjs docs, for search. It
 *   holds workspace pages and database rows (`database_id` set). It can always be
 *   rebuilt from `doc_updates`.
 * - `settings`: small JSON key/value store for app preferences.
 * - `files`: metadata of attachments stored by `FileStore`.
 * - `link_previews`: cached bookmark metadata, keyed by URL.
 * - `reminders`: `@remind` mentions found in pages, and whether each has fired.
 */

/** Schema migrations; index + 1 is the `user_version` each one produces. */
export const MIGRATIONS: string[] = [
  `
  CREATE TABLE doc_updates (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    doc_id TEXT NOT NULL,
    data BLOB NOT NULL,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX doc_updates_doc ON doc_updates (doc_id, seq);

  CREATE TABLE pages (
    id TEXT PRIMARY KEY,
    parent_id TEXT,
    title TEXT NOT NULL,
    icon TEXT,
    sort_key TEXT NOT NULL,
    in_trash INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );

  CREATE VIRTUAL TABLE page_fts USING fts5 (
    page_id UNINDEXED,
    title,
    body,
    tokenize = 'unicode61 remove_diacritics 2'
  );

  CREATE TABLE settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );
  `,
  // 2: attachments and cached link previews (Phase 1 M3).
  `
  CREATE TABLE files (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    mime TEXT NOT NULL,
    size INTEGER NOT NULL,
    created_at INTEGER NOT NULL
  );

  CREATE TABLE link_previews (
    url TEXT PRIMARY KEY,
    data TEXT NOT NULL,
    fetched_at INTEGER NOT NULL
  );
  `,
  // 3: reminders from @remind mentions, derived from page docs (Phase 1 M4).
  `
  CREATE TABLE reminders (
    page_id TEXT NOT NULL,
    block_id TEXT NOT NULL,
    fire_at INTEGER NOT NULL,
    text TEXT NOT NULL,
    fired INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (page_id, block_id, fire_at)
  );
  CREATE INDEX reminders_due ON reminders (fired, fire_at);
  `,
  // 4: database rows in the page index, with their property text searchable (Phase 2).
  `
  ALTER TABLE pages ADD COLUMN database_id TEXT;
  CREATE INDEX pages_database ON pages (database_id);

  CREATE VIRTUAL TABLE page_fts_v4 USING fts5 (
    page_id UNINDEXED,
    title,
    body,
    props,
    tokenize = 'unicode61 remove_diacritics 2'
  );
  INSERT INTO page_fts_v4 (page_id, title, body, props)
    SELECT page_id, title, body, '' FROM page_fts;
  DROP TABLE page_fts;
  ALTER TABLE page_fts_v4 RENAME TO page_fts;
  `,
  // 5: links between pages (backlinks) and page history snapshots (Phase 3 M2).
  `
  CREATE TABLE links (
    source_id TEXT NOT NULL,
    target_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    block_id TEXT,
    snippet TEXT NOT NULL DEFAULT ''
  );
  CREATE INDEX links_target ON links (target_id);
  CREATE INDEX links_source ON links (source_id);

  CREATE TABLE doc_versions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    doc_id TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    reason TEXT NOT NULL,
    state BLOB NOT NULL
  );
  CREATE INDEX doc_versions_doc ON doc_versions (doc_id, created_at);
  `,
  // 6: sync with a server (Phase 4 M4): local updates waiting for the server's
  // acknowledgement, and attachments already uploaded.
  `
  CREATE TABLE sync_outbox (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    doc_id TEXT NOT NULL,
    data BLOB NOT NULL
  );
  CREATE TABLE sync_files (
    file_id TEXT PRIMARY KEY
  );
  `,
  // 7: each index entry knows its full-text row (Phase 7 M1). `page_id` can't be indexed
  // in the full-text table, so changing an entry by page id scanned all of it. `props`
  // keeps a row's property text, so unchanged rows aren't written again.
  `
  ALTER TABLE pages ADD COLUMN fts_rowid INTEGER;
  ALTER TABLE pages ADD COLUMN props TEXT NOT NULL DEFAULT '';
  CREATE TEMP TABLE fts_ids AS
    SELECT page_id, MAX(rowid) AS fts_rowid FROM page_fts GROUP BY page_id;
  CREATE INDEX temp.fts_ids_page ON fts_ids (page_id);
  UPDATE pages SET fts_rowid = (SELECT fts_rowid FROM fts_ids WHERE fts_ids.page_id = pages.id);
  UPDATE pages SET props = COALESCE((SELECT props FROM page_fts WHERE rowid = pages.fts_rowid), '')
    WHERE database_id IS NOT NULL;
  DROP TABLE temp.fts_ids;
  `,
  // 8: quick find's filters (Phase 8 N4): the page tree a page lives in and who made it.
  // A database row's tree is its database's.
  `
  ALTER TABLE pages ADD COLUMN tree_id TEXT;
  ALTER TABLE pages ADD COLUMN created_by TEXT;
  `,
  // 9: the dates on database rows, for Meetings' upcoming events. Wall-clock times
  // (YYYY-MM-DD or YYYY-MM-DDTHH:MM), which sort as text.
  `
  CREATE TABLE row_dates (
    row_id TEXT NOT NULL,
    database_id TEXT NOT NULL,
    property_id TEXT NOT NULL,
    start_at TEXT NOT NULL,
    end_at TEXT NOT NULL,
    all_day INTEGER NOT NULL,
    PRIMARY KEY (row_id, property_id)
  );
  CREATE INDEX row_dates_end ON row_dates (end_at);
  CREATE INDEX row_dates_database ON row_dates (database_id);
  `,
  // 10: who each database row is assigned to (a Person property), for My tasks: one entry
  // per row and person, with its first date, whether it's done and its status.
  `
  CREATE TABLE row_tasks (
    row_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    database_id TEXT NOT NULL,
    due TEXT,
    done INTEGER NOT NULL,
    status TEXT,
    PRIMARY KEY (row_id, user_id)
  );
  CREATE INDEX row_tasks_user ON row_tasks (user_id, done);
  CREATE INDEX row_tasks_database ON row_tasks (database_id);
  -- Search in a page and what's inside it walks the tree down.
  CREATE INDEX pages_parent ON pages (parent_id);
  `,
];

/** Settings that belong to this device's sync (never exported to a backup). */
export const isSyncSetting = (key: string) => key.startsWith('sync.');

/** A reference from one page to another, as stored for backlinks. */
export interface LinkRow {
  target: string;
  kind: string;
  blockId: string | null;
  snippet: string;
}

/** A page linking here, with where (block) and how. */
export interface Backlink {
  id: string;
  title: string;
  icon: string | null;
  databaseId: string | null;
  blockId: string | null;
  kind: string;
  snippet: string;
}

/** A saved state of a doc (page history). */
export interface DocVersion {
  id: number;
  docId: string;
  createdAt: number;
  /** Why it was taken: `edit` (an editing session), `restore`, `template`, … */
  reason: string;
}

export interface PageIndexRow {
  id: string;
  parentId: string | null;
  title: string;
  icon: string | null;
  sortKey: string;
  /** The page or one of its ancestors is in the trash. */
  inTrash: boolean;
  createdAt: number;
  updatedAt: number;
  /** The page tree it lives in, in a forest. */
  treeId?: string | null;
  /** Who made it, when known. */
  createdBy?: string | null;
}

/** A database row in the page index. */
export interface RowIndexRow {
  id: string;
  title: string;
  icon: string | null;
  sortKey: string;
  inTrash: boolean;
  createdAt: number;
  updatedAt: number;
  createdBy?: string | null;
  /** Text of the row's properties, searchable. */
  props: string;
}

/** An entry of the `pages` table, as stored. */
interface StoredEntry {
  id: string;
  fts_rowid: number | null;
  parent_id: string | null;
  title: string;
  icon: string | null;
  sort_key: string;
  in_trash: number;
  created_at: number;
  updated_at: number;
  props?: string;
  tree_id: string | null;
  created_by: string | null;
}

export interface FileRecord {
  /** `<sha256>.<ext>`: content-addressed, so identical files are stored once. */
  id: string;
  name: string;
  mime: string;
  size: number;
  createdAt: number;
}

export interface Reminder {
  pageId: string;
  blockId: string;
  pageTitle: string;
  fireAt: number;
  text: string;
}

/** A database row's date in a time range (Meetings' upcoming events). */
export interface UpcomingEvent {
  rowId: string;
  title: string;
  icon: string | null;
  databaseId: string;
  databaseTitle: string;
  /** The date property's id. */
  propertyId: string;
  /** Wall-clock times: `YYYY-MM-DD` or `YYYY-MM-DDTHH:MM`. */
  start: string;
  end: string;
  allDay: boolean;
}

/** A row's date as the index keeps it (see `readRowDates`). */
/** A row assigned to someone, as My tasks lists it. */
export interface MyTask {
  rowId: string;
  title: string;
  icon: string | null;
  databaseId: string;
  databaseTitle: string;
  due: string | null;
  done: boolean;
  status: string | null;
}

export interface RowTaskEntry {
  rowId: string;
  userId: string;
  due: string | null;
  done: boolean;
  status: string | null;
}

export interface RowDateEntry {
  rowId: string;
  propertyId: string;
  start: string;
  end: string;
  allDay: boolean;
}

export interface SearchResult {
  id: string;
  title: string;
  icon: string | null;
  /** The database a row belongs to; `null` for pages. */
  databaseId: string | null;
  /** Matching excerpt with hits wrapped in `[` `]`. */
  snippet: string;
  createdAt: number;
  updatedAt: number;
}

/** Set once every database's row dates were indexed (migration 9 starts empty). */
const ROW_DATES_INDEXED = 'index.rowDates';
const ROW_TASKS_INDEXED = 'index.rowTasks';

/** Block id prefix of reminders set on date properties (not in page content). */
const PROPERTY_REMINDER = 'prop:';

/** Turn free text into an FTS5 query that prefix-matches every word. */
function toFtsQuery(input: string): string | null {
  const terms = input.match(/[\p{L}\p{N}_]+/gu);
  if (!terms) return null;
  return terms.map((t) => `"${t}"*`).join(' ');
}

export class SqliteStore {
  readonly db: DatabaseSync;

  constructor(path: string) {
    this.db = new DatabaseSync(path);
    this.db.exec(
      // Workers (exports, imports) open their own connections: wait for a writer, don't fail.
      'PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;',
    );
    this.migrate();
  }

  /** Prepared statements by SQL: preparing one costs more than running it. */
  private readonly statements = new Map<string, StatementSync>();

  private stmt(sql: string): StatementSync {
    let statement = this.statements.get(sql);
    if (!statement) this.statements.set(sql, (statement = this.db.prepare(sql)));
    return statement;
  }

  private migrate(): void {
    const { user_version: version } = this.stmt('PRAGMA user_version').get() as {
      user_version: number;
    };
    for (let v = version; v < MIGRATIONS.length; v++) {
      this.transaction(() => {
        this.db.exec(MIGRATIONS[v]!);
        this.db.exec(`PRAGMA user_version = ${v + 1}`);
      });
    }
  }

  transaction<T>(fn: () => T): T {
    this.db.exec('BEGIN');
    try {
      const result = fn();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  // --- Yjs document updates -------------------------------------------------

  /**
   * Store an update; with `outbox`, also queue it for the sync server (or, given parts,
   * those instead: an update too large to push in one piece), in the same transaction (a
   * savepoint, so it nests): a crash can't keep one without the other.
   */
  appendUpdate(
    docId: string,
    update: Uint8Array,
    outbox: boolean | readonly Uint8Array[] = false,
  ): void {
    if (!outbox) {
      this.stmt('INSERT INTO doc_updates (doc_id, data, created_at) VALUES (?, ?, ?)').run(
        docId,
        update,
        Date.now(),
      );
      return;
    }
    this.db.exec('SAVEPOINT append_update');
    try {
      this.stmt('INSERT INTO doc_updates (doc_id, data, created_at) VALUES (?, ?, ?)').run(
        docId,
        update,
        Date.now(),
      );
      for (const part of outbox === true ? [update] : outbox) this.outboxAdd(docId, part);
      this.db.exec('RELEASE append_update');
    } catch (error) {
      this.db.exec('ROLLBACK TO append_update');
      this.db.exec('RELEASE append_update');
      throw error;
    }
  }

  // --- Sync outbox ------------------------------------------------------------

  outboxAdd(docId: string, update: Uint8Array): void {
    this.stmt('INSERT INTO sync_outbox (doc_id, data) VALUES (?, ?)').run(docId, update);
  }

  /** Updates not yet acknowledged by the server, oldest first. */
  outboxPending(limit: number): { localId: number; docId: string; update: Uint8Array }[] {
    const rows = this.stmt('SELECT id, doc_id, data FROM sync_outbox ORDER BY id LIMIT ?').all(
      limit,
    ) as { id: number; doc_id: string; data: Uint8Array }[];
    return rows.map((r) => ({ localId: r.id, docId: r.doc_id, update: r.data }));
  }

  outboxRemove(ids: readonly number[]): void {
    const remove = this.stmt('DELETE FROM sync_outbox WHERE id = ?');
    this.transaction(() => {
      for (const id of ids) remove.run(id);
    });
  }

  /** Forget unsent changes to a doc (the server refused them, or the doc went away). */
  outboxRemoveDoc(docId: string): void {
    this.stmt('DELETE FROM sync_outbox WHERE doc_id = ?').run(docId);
  }

  outboxCount(): number {
    return (this.stmt('SELECT count(*) AS n FROM sync_outbox').get() as { n: number }).n;
  }

  outboxClear(): void {
    this.db.exec('DELETE FROM sync_outbox');
  }

  /** Attachments the server has (uploaded, or found there). */
  markFileSynced(id: string): void {
    this.stmt('INSERT OR IGNORE INTO sync_files (file_id) VALUES (?)').run(id);
  }

  /** Local attachments not yet known to be on the server. */
  unsyncedFiles(): FileRecord[] {
    const rows = this.stmt(
      `SELECT * FROM files WHERE id NOT IN (SELECT file_id FROM sync_files) ORDER BY created_at`,
    ).all() as { id: string; name: string; mime: string; size: number; created_at: number }[];
    return rows.map((row) => ({
      id: row.id,
      name: row.name,
      mime: row.mime,
      size: row.size,
      createdAt: row.created_at,
    }));
  }

  unsyncedFileCount(): number {
    return (
      this.stmt(
        'SELECT count(*) AS n FROM files WHERE id NOT IN (SELECT file_id FROM sync_files)',
      ).get() as { n: number }
    ).n;
  }

  clearSyncedFiles(): void {
    this.db.exec('DELETE FROM sync_files');
  }

  getUpdates(docId: string): Uint8Array[] {
    const rows = this.stmt('SELECT data FROM doc_updates WHERE doc_id = ? ORDER BY seq').all(
      docId,
    ) as { data: Uint8Array }[];
    return rows.map((r) => r.data);
  }

  /** Replace a document's update log with one merged update. */
  replaceUpdates(docId: string, merged: Uint8Array): void {
    this.transaction(() => {
      this.stmt('DELETE FROM doc_updates WHERE doc_id = ?').run(docId);
      this.appendUpdate(docId, merged);
    });
  }

  deleteDoc(docId: string): void {
    this.stmt('DELETE FROM doc_updates WHERE doc_id = ?').run(docId);
  }

  listDocIds(): string[] {
    const rows = this.stmt('SELECT DISTINCT doc_id FROM doc_updates').all() as {
      doc_id: string;
    }[];
    return rows.map((r) => r.doc_id);
  }

  // --- Page index -----------------------------------------------------------

  /** Make the index of workspace pages match `rows` exactly (database rows aside). */
  syncPageIndex(rows: PageIndexRow[]): void {
    this.transaction(() => {
      const existing = new Map(
        (
          this.stmt(
            `SELECT id, fts_rowid, parent_id, title, icon, sort_key, in_trash, created_at,
                      updated_at, tree_id, created_by
               FROM pages WHERE database_id IS NULL`,
          ).all() as unknown as StoredEntry[]
        ).map((r) => [r.id, r]),
      );
      const update = this.stmt(`
        UPDATE pages SET parent_id = ?, title = ?, icon = ?, sort_key = ?, in_trash = ?,
          created_at = ?, updated_at = ?, tree_id = ?, created_by = ?
        WHERE id = ?
      `);
      for (const row of rows) {
        const old = existing.get(row.id);
        existing.delete(row.id);
        if (!old) {
          const ftsRowid = this.ftsEntry(row.id, row.title, null);
          this.insertEntry(row.id, row.parentId, null, row, '', ftsRowid);
          continue;
        }
        const inTrash = row.inTrash ? 1 : 0;
        if (
          old.parent_id !== row.parentId ||
          old.title !== row.title ||
          old.icon !== row.icon ||
          old.sort_key !== row.sortKey ||
          old.in_trash !== inTrash ||
          old.created_at !== row.createdAt ||
          old.updated_at !== row.updatedAt ||
          old.tree_id !== (row.treeId ?? null) ||
          old.created_by !== (row.createdBy ?? null)
        ) {
          update.run(
            row.parentId,
            row.title,
            row.icon,
            row.sortKey,
            inTrash,
            row.createdAt,
            row.updatedAt,
            row.treeId ?? null,
            row.createdBy ?? null,
            row.id,
          );
        }
        if (old.title !== row.title || old.fts_rowid === null) {
          this.ftsEntry(row.id, row.title, null, old.fts_rowid);
        }
      }
      for (const id of existing.keys()) this.removePageIndex(id);
    });
  }

  /**
   * Make the index of one database's rows match `rows`. Returns the ids that were
   * added and removed (so the caller can index or drop their content docs). Only rows
   * that changed are written.
   */
  syncRowIndex(databaseId: string, rows: RowIndexRow[]): { added: string[]; removed: string[] } {
    const added: string[] = [];
    const removed: string[] = [];
    this.transaction(() => {
      const existing = new Map(
        (
          this.stmt(
            `SELECT id, fts_rowid, parent_id, title, icon, sort_key, in_trash, created_at,
                      updated_at, props, tree_id, created_by
               FROM pages WHERE database_id = ?`,
          ).all(databaseId) as unknown as StoredEntry[]
        ).map((r) => [r.id, r]),
      );
      for (const row of rows) {
        if (this.writeRowEntry(databaseId, row, existing.get(row.id))) added.push(row.id);
        existing.delete(row.id);
      }
      for (const id of existing.keys()) {
        this.removePageIndex(id);
        removed.push(id);
      }
    });
    return { added, removed };
  }

  /**
   * Index the rows of a database that changed since the last sync (`changed`), and drop
   * the ones that are gone; like `syncRowIndex`, without reading the other rows.
   */
  updateRowIndex(
    databaseId: string,
    changed: readonly RowIndexRow[],
    gone: readonly string[],
  ): { added: string[]; removed: string[] } {
    const added: string[] = [];
    const removed: string[] = [];
    this.transaction(() => {
      const get = this.stmt(
        `SELECT id, database_id, fts_rowid, parent_id, title, icon, sort_key, in_trash,
                created_at, updated_at, props, tree_id, created_by
         FROM pages WHERE id = ?`,
      );
      for (const row of changed) {
        const old = get.get(row.id) as (StoredEntry & { database_id: string | null }) | undefined;
        const mine = old?.database_id === databaseId ? old : undefined;
        if (this.writeRowEntry(databaseId, row, mine)) added.push(row.id);
      }
      for (const id of gone) {
        const old = get.get(id) as { database_id: string | null } | undefined;
        if (old?.database_id !== databaseId) continue;
        this.removePageIndex(id);
        removed.push(id);
      }
    });
    return { added, removed };
  }

  /** Write one row's index entry, given what's stored for it; true when it's new. */
  private writeRowEntry(
    databaseId: string,
    row: RowIndexRow,
    old: StoredEntry | undefined,
  ): boolean {
    if (!old) {
      const ftsRowid = this.ftsEntry(row.id, row.title, row.props);
      this.insertEntry(row.id, databaseId, databaseId, row, row.props, ftsRowid);
      return true;
    }
    const inTrash = row.inTrash ? 1 : 0;
    if (
      old.title !== row.title ||
      old.icon !== row.icon ||
      old.sort_key !== row.sortKey ||
      old.in_trash !== inTrash ||
      old.created_at !== row.createdAt ||
      old.updated_at !== row.updatedAt ||
      old.props !== row.props ||
      old.created_by !== (row.createdBy ?? null)
    ) {
      this.stmt(
        `UPDATE pages SET title = ?, icon = ?, sort_key = ?, in_trash = ?, created_at = ?,
             updated_at = ?, props = ?, created_by = ?
           WHERE id = ?`,
      ).run(
        row.title,
        row.icon,
        row.sortKey,
        inTrash,
        row.createdAt,
        row.updatedAt,
        row.props,
        row.createdBy ?? null,
        row.id,
      );
    }
    if (old.title !== row.title || old.props !== row.props || old.fts_rowid === null) {
      this.ftsEntry(row.id, row.title, row.props, old.fts_rowid);
    }
    return false;
  }

  /**
   * Write a page's full-text title (and property text, for rows) at `rowid`, or in a new
   * full-text row; returns its rowid. A page that had an entry elsewhere (it moved between
   * the workspace and a database) keeps its full-text row.
   */
  private ftsEntry(
    id: string,
    title: string,
    props: string | null,
    rowid: number | null = this.ftsRowidOf(id),
  ): number {
    if (rowid !== null) {
      if (props === null) {
        this.stmt('UPDATE page_fts SET title = ? WHERE rowid = ?').run(title, rowid);
      } else {
        this.stmt('UPDATE page_fts SET title = ?, props = ? WHERE rowid = ?').run(
          title,
          props,
          rowid,
        );
      }
      return rowid;
    }
    const { lastInsertRowid } = this.stmt(
      "INSERT INTO page_fts (page_id, title, body, props) VALUES (?, ?, '', ?)",
    ).run(id, title, props ?? '');
    this.stmt('UPDATE pages SET fts_rowid = ? WHERE id = ?').run(lastInsertRowid, id);
    return Number(lastInsertRowid);
  }

  private ftsRowidOf(id: string): number | null {
    const row = this.stmt('SELECT fts_rowid FROM pages WHERE id = ?').get(id) as
      { fts_rowid: number | null } | undefined;
    return row?.fts_rowid ?? null;
  }

  private insertEntry(
    id: string,
    parentId: string | null,
    databaseId: string | null,
    row: Omit<PageIndexRow, 'id' | 'parentId'>,
    props: string,
    ftsRowid: number,
  ): void {
    this.stmt(
      `INSERT INTO pages
           (id, parent_id, database_id, title, icon, sort_key, in_trash, created_at, updated_at,
            props, fts_rowid, tree_id, created_by)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (id) DO UPDATE SET
           parent_id = excluded.parent_id, database_id = excluded.database_id,
           title = excluded.title, icon = excluded.icon, sort_key = excluded.sort_key,
           in_trash = excluded.in_trash, created_at = excluded.created_at,
           updated_at = excluded.updated_at, props = excluded.props,
           fts_rowid = excluded.fts_rowid, tree_id = excluded.tree_id,
           created_by = excluded.created_by`,
    ).run(
      id,
      parentId,
      databaseId,
      row.title,
      row.icon,
      row.sortKey,
      row.inTrash ? 1 : 0,
      row.createdAt,
      row.updatedAt,
      props,
      ftsRowid,
      row.treeId ?? null,
      row.createdBy ?? null,
    );
  }

  /** Ids of a database's rows in the index. */
  rowIdsOf(databaseId: string): string[] {
    return (
      this.stmt('SELECT id FROM pages WHERE database_id = ?').all(databaseId) as {
        id: string;
      }[]
    ).map((r) => r.id);
  }

  /**
   * Where a page lives: `{ databaseId: null }` for a workspace page, the database for
   * a row, `null` if the index doesn't know the id.
   */
  locatePage(id: string): { databaseId: string | null } | null {
    const row = this.stmt('SELECT database_id FROM pages WHERE id = ?').get(id) as
      { database_id: string | null } | undefined;
    return row ? { databaseId: row.database_id } : null;
  }

  removePageIndex(id: string): void {
    const rowid = this.ftsRowidOf(id);
    this.stmt('DELETE FROM pages WHERE id = ?').run(id);
    if (rowid !== null) this.stmt('DELETE FROM page_fts WHERE rowid = ?').run(rowid);
    this.stmt('DELETE FROM links WHERE source_id = ?').run(id);
    this.stmt('DELETE FROM row_dates WHERE row_id = ?').run(id);
    this.stmt('DELETE FROM row_tasks WHERE row_id = ?').run(id);
  }

  // --- Links (backlinks) ------------------------------------------------------

  /** Replace the links of `kinds` that `sourceId` makes (others are kept). */
  replaceLinks(sourceId: string, kinds: readonly string[], links: readonly LinkRow[]): void {
    this.transaction(() => {
      const placeholders = kinds.map(() => '?').join(',');
      this.stmt(`DELETE FROM links WHERE source_id = ? AND kind IN (${placeholders})`).run(
        sourceId,
        ...kinds,
      );
      const insert = this.stmt(
        'INSERT INTO links (source_id, target_id, kind, block_id, snippet) VALUES (?, ?, ?, ?, ?)',
      );
      for (const link of links) {
        if (link.target === sourceId) continue;
        insert.run(sourceId, link.target, link.kind, link.blockId, link.snippet);
      }
    });
  }

  /**
   * Replace the links of one kind that each of `sources` makes, in one transaction.
   * Sources whose links didn't change aren't written.
   */
  replaceLinksOf(kind: string, sources: ReadonlyMap<string, readonly LinkRow[]>): void {
    const key = (target: string, blockId: string | null, snippet: string) =>
      JSON.stringify([target, blockId, snippet]);
    this.transaction(() => {
      type Stored = {
        source_id: string;
        target_id: string;
        block_id: string | null;
        snippet: string;
      };
      const existing = new Map<string, string[]>();
      // A few sources: by source (indexed); many: one pass over the kind's links.
      const stored =
        sources.size <= 500
          ? [...sources.keys()].flatMap(
              (id) =>
                this.stmt(
                  'SELECT source_id, target_id, block_id, snippet FROM links WHERE source_id = ? AND kind = ?',
                ).all(id, kind) as Stored[],
            )
          : (this.stmt(
              'SELECT source_id, target_id, block_id, snippet FROM links WHERE kind = ?',
            ).all(kind) as Stored[]);
      for (const link of stored) {
        if (!sources.has(link.source_id)) continue;
        let keys = existing.get(link.source_id);
        if (!keys) existing.set(link.source_id, (keys = []));
        keys.push(key(link.target_id, link.block_id, link.snippet));
      }
      const remove = this.stmt('DELETE FROM links WHERE source_id = ? AND kind = ?');
      const insert = this.stmt(
        'INSERT INTO links (source_id, target_id, kind, block_id, snippet) VALUES (?, ?, ?, ?, ?)',
      );
      for (const [sourceId, links] of sources) {
        const wanted = links.filter((link) => link.target !== sourceId);
        const next = wanted.map((l) => key(l.target, l.blockId, l.snippet)).sort();
        const before = (existing.get(sourceId) ?? []).sort();
        if (next.length === before.length && next.every((k, i) => k === before[i])) continue;
        remove.run(sourceId, kind);
        for (const link of wanted) {
          insert.run(sourceId, link.target, kind, link.blockId, link.snippet);
        }
      }
    });
  }

  /** Live pages and rows that link to `targetId` (one entry per linking block). */
  backlinks(targetId: string, kinds: readonly string[]): Backlink[] {
    const placeholders = kinds.map(() => '?').join(',');
    const rows = this.stmt(
      `SELECT p.id, p.title, p.icon, p.database_id AS databaseId,
                l.block_id AS blockId, l.kind, l.snippet
         FROM links l
         JOIN pages p ON p.id = l.source_id
         LEFT JOIN pages d ON d.id = p.database_id
         WHERE l.target_id = ? AND l.kind IN (${placeholders})
           AND p.in_trash = 0 AND COALESCE(d.in_trash, 0) = 0
         ORDER BY p.updated_at DESC`,
    ).all(targetId, ...kinds) as unknown as Backlink[];
    return rows.map((r) => ({ ...r }));
  }

  /** How many live pages show a synced block (its original included). */
  syncedPlaces(syncedId: string): number {
    const row = this.stmt(
      `SELECT COUNT(DISTINCT l.source_id) AS n FROM links l
         JOIN pages p ON p.id = l.source_id
         WHERE l.target_id = ? AND l.kind = 'synced' AND p.in_trash = 0`,
    ).get(syncedId) as { n: number };
    return row.n;
  }

  // --- Page history -----------------------------------------------------------

  addVersion(docId: string, state: Uint8Array, reason: string, now = Date.now()): number {
    const result = this.stmt(
      'INSERT INTO doc_versions (doc_id, created_at, reason, state) VALUES (?, ?, ?, ?)',
    ).run(docId, now, reason, state);
    return Number(result.lastInsertRowid);
  }

  /** A doc's versions, newest first. */
  listVersions(docId: string): DocVersion[] {
    return (
      this.stmt(
        `SELECT id, doc_id AS docId, created_at AS createdAt, reason FROM doc_versions
           WHERE doc_id = ? ORDER BY created_at DESC, id DESC`,
      ).all(docId) as unknown as DocVersion[]
    ).map((r) => ({ ...r }));
  }

  lastVersionTime(docId: string): number | null {
    const row = this.stmt('SELECT MAX(created_at) AS t FROM doc_versions WHERE doc_id = ?').get(
      docId,
    ) as { t: number | null };
    return row.t;
  }

  getVersionState(id: number): { docId: string; state: Uint8Array } | null {
    const row = this.stmt('SELECT doc_id AS docId, state FROM doc_versions WHERE id = ?').get(
      id,
    ) as { docId: string; state: Uint8Array } | undefined;
    return row ? { docId: row.docId, state: row.state } : null;
  }

  /**
   * Keep every version from the last `keepAllDays`, then the newest one per day for
   * up to `maxDays`; delete the rest. Returns how many were deleted.
   */
  pruneVersions(now = Date.now(), keepAllDays = 7, maxDays = 90): number {
    const day = 86_400_000;
    let deleted = 0;
    this.transaction(() => {
      deleted += Number(
        this.stmt('DELETE FROM doc_versions WHERE created_at < ?').run(now - maxDays * day).changes,
      );
      // Older than a week: keep the newest version of each doc per day.
      deleted += Number(
        this.stmt(
          `DELETE FROM doc_versions WHERE created_at < ? AND id NOT IN (
               SELECT id FROM (
                 SELECT id, ROW_NUMBER() OVER (
                   PARTITION BY doc_id, created_at / ${day}
                   ORDER BY created_at DESC, id DESC
                 ) AS n
                 FROM doc_versions WHERE created_at < ?
               ) WHERE n = 1
             )`,
        ).run(now - keepAllDays * day, now - keepAllDays * day).changes,
      );
    });
    return deleted;
  }

  deleteVersions(docId: string): void {
    this.stmt('DELETE FROM doc_versions WHERE doc_id = ?').run(docId);
  }

  getPageIndex(id: string): PageIndexRow | null {
    const row = this.stmt('SELECT * FROM pages WHERE id = ?').get(id) as
      Record<string, unknown> | undefined;
    if (!row) return null;
    return {
      id: row.id as string,
      parentId: row.parent_id as string | null,
      title: row.title as string,
      icon: row.icon as string | null,
      sortKey: row.sort_key as string,
      inTrash: row.in_trash === 1,
      createdAt: row.created_at as number,
      updatedAt: row.updated_at as number,
    };
  }

  setPageBody(id: string, body: string): void {
    const rowid = this.ftsRowidOf(id);
    if (rowid !== null) this.stmt('UPDATE page_fts SET body = ? WHERE rowid = ?').run(body, rowid);
  }

  /**
   * Full-text search, with quick find's filters and sorting. With an empty query and a filter
   * or sort, lists the pages that match (no snippet).
   */
  search(query: string, options: SearchOptions = {}): SearchResult[] {
    const limit = options.limit ?? 20;
    const fts = toFtsQuery(query);
    const where = ['p.in_trash = 0', 'COALESCE(d.in_trash, 0) = 0'];
    const params: (string | number)[] = [];
    if (options.trees?.length) {
      // A row is in its database's tree.
      where.push(`COALESCE(p.tree_id, d.tree_id) IN (${options.trees.map(() => '?').join(', ')})`);
      params.push(...options.trees);
    }
    if (options.under) {
      // The page, its sub-pages and the rows of databases in it, all the way down.
      where.push(`p.id IN (
        WITH RECURSIVE sub(id) AS (
          SELECT ?
          UNION SELECT c.id FROM pages c JOIN sub ON c.parent_id = sub.id
          UNION SELECT c.id FROM pages c JOIN sub ON c.database_id = sub.id
        ) SELECT id FROM sub)`);
      params.push(options.under);
    }
    if (options.editedAfter !== undefined) {
      where.push('p.updated_at >= ?');
      params.push(options.editedAfter);
    }
    if (options.createdBy) {
      where.push('p.created_by = ?');
      params.push(options.createdBy);
    }
    const order =
      options.sort === 'edited'
        ? 'p.updated_at DESC'
        : options.sort === 'created'
          ? 'p.created_at DESC'
          : fts
            ? 'bm25(page_fts, 0, 10.0, 1.0, 2.0)'
            : 'p.updated_at DESC';
    const columns = `p.id, p.title, p.icon, p.database_id AS databaseId,
        p.created_at AS createdAt, p.updated_at AS updatedAt`;
    let rows: SearchResult[];
    if (fts) {
      // Titles only: the match is limited to the title column.
      const match = options.titlesOnly ? `title : (${fts})` : fts;
      rows = this.stmt(
        `SELECT ${columns}, snippet(page_fts, -1, '[', ']', '…', 12) AS snippet
           FROM page_fts
           JOIN pages p ON p.id = page_fts.page_id
           LEFT JOIN pages d ON d.id = p.database_id
           WHERE page_fts MATCH ? AND ${where.join(' AND ')}
           ORDER BY ${order}
           LIMIT ?`,
      ).all(match, ...params, limit) as unknown as SearchResult[];
    } else {
      if (query.trim() || !hasSearchFilters(options)) return [];
      rows = this.stmt(
        `SELECT ${columns}, '' AS snippet
           FROM pages p
           LEFT JOIN pages d ON d.id = p.database_id
           WHERE ${where.join(' AND ')}
           ORDER BY ${order}
           LIMIT ?`,
      ).all(...params, limit) as unknown as SearchResult[];
    }
    return rows.map((r) => ({ ...r }));
  }

  // --- Files and link previews ------------------------------------------------

  putFileRecord(file: FileRecord): void {
    this.stmt(
      `INSERT INTO files (id, name, mime, size, created_at) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT (id) DO NOTHING`,
    ).run(file.id, file.name, file.mime, file.size, file.createdAt);
  }

  getFileRecord(id: string): FileRecord | null {
    const row = this.stmt('SELECT * FROM files WHERE id = ?').get(id) as
      { id: string; name: string; mime: string; size: number; created_at: number } | undefined;
    return row
      ? { id: row.id, name: row.name, mime: row.mime, size: row.size, createdAt: row.created_at }
      : null;
  }

  listFileRecords(): FileRecord[] {
    const rows = this.stmt('SELECT * FROM files ORDER BY created_at').all() as {
      id: string;
      name: string;
      mime: string;
      size: number;
      created_at: number;
    }[];
    return rows.map((row) => ({
      id: row.id,
      name: row.name,
      mime: row.mime,
      size: row.size,
      createdAt: row.created_at,
    }));
  }

  getLinkPreview<T>(url: string, maxAgeMs: number): T | null {
    const row = this.stmt('SELECT data, fetched_at FROM link_previews WHERE url = ?').get(url) as
      { data: string; fetched_at: number } | undefined;
    if (!row || Date.now() - row.fetched_at > maxAgeMs) return null;
    return JSON.parse(row.data) as T;
  }

  putLinkPreview(url: string, data: unknown): void {
    this.stmt(
      `INSERT INTO link_previews (url, data, fetched_at) VALUES (?, ?, ?)
         ON CONFLICT (url) DO UPDATE SET data = excluded.data, fetched_at = excluded.fetched_at`,
    ).run(url, JSON.stringify(data), Date.now());
  }

  // --- Reminders ------------------------------------------------------------

  /**
   * Make a page's reminders match `reminders`. A reminder is identified by its block
   * and time, so editing the text around it keeps its `fired` flag (no second
   * notification) while picking up the new text.
   */
  /** Replace a page's content reminders (`@remind` mentions), keeping fired state. */
  replaceReminders(
    pageId: string,
    reminders: { blockId: string; fireAt: number; text: string }[],
  ): void {
    this.transaction(() => {
      const scope = `page_id = ? AND block_id NOT LIKE '${PROPERTY_REMINDER}%'`;
      const fired = new Set(
        (
          this.stmt(`SELECT block_id, fire_at FROM reminders WHERE ${scope} AND fired = 1`).all(
            pageId,
          ) as { block_id: string; fire_at: number }[]
        ).map((r) => `${r.block_id}@${r.fire_at}`),
      );
      this.stmt(`DELETE FROM reminders WHERE ${scope}`).run(pageId);
      const insert = this.stmt(
        'INSERT OR IGNORE INTO reminders (page_id, block_id, fire_at, text, fired) VALUES (?, ?, ?, ?, ?)',
      );
      for (const r of reminders) {
        insert.run(
          pageId,
          r.blockId,
          r.fireAt,
          r.text,
          fired.has(`${r.blockId}@${r.fireAt}`) ? 1 : 0,
        );
      }
    });
  }

  /**
   * Replace the reminders on date properties of a database's rows (block ids
   * `prop:<propertyId>`), keeping fired state. Call after `syncRowIndex`.
   */
  replacePropertyReminders(
    databaseId: string,
    reminders: { rowId: string; propertyId: string; fireAt: number; text: string }[],
  ): void {
    this.transaction(() => {
      const scope = `block_id LIKE '${PROPERTY_REMINDER}%'
        AND page_id IN (SELECT id FROM pages WHERE database_id = ?)`;
      const fired = new Set(
        (
          this.stmt(
            `SELECT page_id, block_id, fire_at FROM reminders WHERE ${scope} AND fired = 1`,
          ).all(databaseId) as { page_id: string; block_id: string; fire_at: number }[]
        ).map((r) => `${r.page_id}/${r.block_id}@${r.fire_at}`),
      );
      this.stmt(`DELETE FROM reminders WHERE ${scope}`).run(databaseId);
      const insert = this.stmt(
        'INSERT OR IGNORE INTO reminders (page_id, block_id, fire_at, text, fired) VALUES (?, ?, ?, ?, ?)',
      );
      for (const r of reminders) {
        const blockId = `${PROPERTY_REMINDER}${r.propertyId}`;
        insert.run(
          r.rowId,
          blockId,
          r.fireAt,
          r.text,
          fired.has(`${r.rowId}/${blockId}@${r.fireAt}`) ? 1 : 0,
        );
      }
    });
  }

  // --- Row dates (Meetings) ------------------------------------------------

  /** Replace the dates of a database's rows. */
  replaceRowDates(databaseId: string, dates: readonly RowDateEntry[]): void {
    this.transaction(() => {
      this.stmt('DELETE FROM row_dates WHERE database_id = ?').run(databaseId);
      this.insertRowDates(databaseId, dates);
    });
  }

  /** Replace the dates of some rows (`rowIds`) of a database; other rows' are kept. */
  updateRowDates(
    databaseId: string,
    rowIds: readonly string[],
    dates: readonly RowDateEntry[],
  ): void {
    if (rowIds.length === 0) return;
    this.transaction(() => {
      const remove = this.stmt('DELETE FROM row_dates WHERE row_id = ?');
      for (const rowId of rowIds) remove.run(rowId);
      this.insertRowDates(databaseId, dates);
    });
  }

  private insertRowDates(databaseId: string, dates: readonly RowDateEntry[]): void {
    const insert = this.stmt(
      `INSERT OR REPLACE INTO row_dates
         (row_id, database_id, property_id, start_at, end_at, all_day) VALUES (?, ?, ?, ?, ?, ?)`,
    );
    for (const d of dates) {
      insert.run(d.rowId, databaseId, d.propertyId, d.start, d.end, d.allDay ? 1 : 0);
    }
  }

  // --- Row tasks (My tasks) ----------------------------------------------------

  /** Replace who a database's rows are assigned to. */
  replaceRowTasks(databaseId: string, tasks: readonly RowTaskEntry[]): void {
    this.transaction(() => {
      this.stmt('DELETE FROM row_tasks WHERE database_id = ?').run(databaseId);
      this.insertRowTasks(databaseId, tasks);
    });
  }

  /** Replace the assignments of some rows (`rowIds`) of a database; other rows' are kept. */
  updateRowTasks(databaseId: string, rowIds: readonly string[], tasks: readonly RowTaskEntry[]) {
    if (rowIds.length === 0) return;
    this.transaction(() => {
      const remove = this.stmt('DELETE FROM row_tasks WHERE row_id = ?');
      for (const rowId of rowIds) remove.run(rowId);
      this.insertRowTasks(databaseId, tasks);
    });
  }

  private insertRowTasks(databaseId: string, tasks: readonly RowTaskEntry[]): void {
    const insert = this.stmt(
      `INSERT OR REPLACE INTO row_tasks (row_id, user_id, database_id, due, done, status)
       VALUES (?, ?, ?, ?, ?, ?)`,
    );
    for (const t of tasks) {
      insert.run(t.rowId, t.userId, databaseId, t.due, t.done ? 1 : 0, t.status);
    }
  }

  hasRowTasksIndex(): boolean {
    return this.getSetting<boolean>(ROW_TASKS_INDEXED) === true;
  }

  markRowTasksIndexed(): void {
    this.setSetting(ROW_TASKS_INDEXED, true);
  }

  /**
   * The rows assigned to `userId` in every database (not trashed, nor in a trashed
   * database), dated ones first by date, then the rest by title. Done ones only if asked.
   */
  myTasks(userId: string, includeDone: boolean, limit: number): MyTask[] {
    const rows = this.stmt(
      `SELECT t.row_id, t.database_id, t.due, t.done, t.status,
              r.title, r.icon, db.title AS database_title
         FROM row_tasks t
         JOIN pages r ON r.id = t.row_id
         JOIN pages db ON db.id = t.database_id
        WHERE t.user_id = ? AND (? = 1 OR t.done = 0) AND r.in_trash = 0 AND db.in_trash = 0
        ORDER BY t.due IS NULL, t.due, r.title
        LIMIT ?`,
    ).all(userId, includeDone ? 1 : 0, limit) as {
      row_id: string;
      database_id: string;
      due: string | null;
      done: number;
      status: string | null;
      title: string;
      icon: string | null;
      database_title: string;
    }[];
    return rows.map((r) => ({
      rowId: r.row_id,
      title: r.title,
      icon: r.icon,
      databaseId: r.database_id,
      databaseTitle: r.database_title,
      due: r.due,
      done: r.done === 1,
      status: r.status,
    }));
  }

  /** Whether any database's dates were indexed (else they need a first pass). */
  hasRowDatesIndex(): boolean {
    return this.getSetting<boolean>(ROW_DATES_INDEXED) === true;
  }

  markRowDatesIndexed(): void {
    this.setSetting(ROW_DATES_INDEXED, true);
  }

  /**
   * Rows with a date that ends at or after `from` and starts before `to` (wall-clock times),
   * soonest first, leaving out trashed rows and rows of trashed databases.
   */
  upcomingEvents(from: string, to: string, limit: number): UpcomingEvent[] {
    const rows = this.stmt(
      `SELECT d.row_id, d.database_id, d.property_id, d.start_at, d.end_at, d.all_day,
              r.title, r.icon, db.title AS database_title
         FROM row_dates d
         JOIN pages r ON r.id = d.row_id
         JOIN pages db ON db.id = d.database_id
        WHERE d.end_at >= ? AND d.start_at < ? AND r.in_trash = 0 AND db.in_trash = 0
        ORDER BY d.start_at, r.title
        LIMIT ?`,
    ).all(from, to, limit) as {
      row_id: string;
      database_id: string;
      property_id: string;
      start_at: string;
      end_at: string;
      all_day: number;
      title: string;
      icon: string | null;
      database_title: string;
    }[];
    return rows.map((r) => ({
      rowId: r.row_id,
      title: r.title,
      icon: r.icon,
      databaseId: r.database_id,
      databaseTitle: r.database_title,
      propertyId: r.property_id,
      start: r.start_at,
      end: r.end_at,
      allDay: r.all_day === 1,
    }));
  }

  /** Unfired reminders due by `now`, on pages that are not in the trash. */
  /**
   * Replace the date-property reminders of some rows (`rowIds`) of a database with
   * `reminders`, keeping whether each one already fired; other rows' are kept.
   */
  updatePropertyReminders(
    rowIds: readonly string[],
    reminders: { rowId: string; propertyId: string; fireAt: number; text: string }[],
  ): void {
    if (rowIds.length === 0) return;
    this.transaction(() => {
      const ofRow = `page_id = ? AND block_id LIKE '${PROPERTY_REMINDER}%'`;
      const firedOf = this.stmt(
        `SELECT page_id, block_id, fire_at FROM reminders WHERE ${ofRow} AND fired = 1`,
      );
      const remove = this.stmt(`DELETE FROM reminders WHERE ${ofRow}`);
      const fired = new Set<string>();
      for (const rowId of rowIds) {
        for (const r of firedOf.all(rowId) as {
          page_id: string;
          block_id: string;
          fire_at: number;
        }[]) {
          fired.add(`${r.page_id}/${r.block_id}@${r.fire_at}`);
        }
        remove.run(rowId);
      }
      const insert = this.stmt(
        'INSERT OR IGNORE INTO reminders (page_id, block_id, fire_at, text, fired) VALUES (?, ?, ?, ?, ?)',
      );
      for (const r of reminders) {
        const blockId = `${PROPERTY_REMINDER}${r.propertyId}`;
        const key = `${r.rowId}/${blockId}@${r.fireAt}`;
        insert.run(r.rowId, blockId, r.fireAt, r.text, fired.has(key) ? 1 : 0);
      }
    });
  }

  dueReminders(now: number): Reminder[] {
    const rows = this.stmt(
      `SELECT r.page_id, r.block_id, r.fire_at, r.text, p.title
         FROM reminders r JOIN pages p ON p.id = r.page_id
         WHERE r.fired = 0 AND r.fire_at <= ? AND p.in_trash = 0
         ORDER BY r.fire_at`,
    ).all(now) as {
      page_id: string;
      block_id: string;
      fire_at: number;
      text: string;
      title: string;
    }[];
    return rows.map((r) => ({
      pageId: r.page_id,
      blockId: r.block_id,
      fireAt: r.fire_at,
      text: r.text,
      pageTitle: r.title,
    }));
  }

  /** The next `limit` reminders still to come (from `from` on), on pages not in the trash. */
  upcomingReminders(
    from: number,
    limit: number,
  ): (Omit<Reminder, 'blockId'> & { blockId: string | null })[] {
    const rows = this.stmt(
      `SELECT r.page_id, r.block_id, r.fire_at, r.text, p.title
         FROM reminders r JOIN pages p ON p.id = r.page_id
         WHERE r.fired = 0 AND r.fire_at >= ? AND p.in_trash = 0
         ORDER BY r.fire_at LIMIT ?`,
    ).all(from, limit) as {
      page_id: string;
      block_id: string;
      fire_at: number;
      text: string;
      title: string;
    }[];
    return rows.map((r) => ({
      pageId: r.page_id,
      // A date property's reminder isn't at a block.
      blockId: r.block_id.startsWith(PROPERTY_REMINDER) ? null : r.block_id,
      fireAt: r.fire_at,
      text: r.text,
      pageTitle: r.title,
    }));
  }

  markReminderFired(reminder: Pick<Reminder, 'pageId' | 'blockId' | 'fireAt'>): void {
    this.stmt(
      'UPDATE reminders SET fired = 1 WHERE page_id = ? AND block_id = ? AND fire_at = ?',
    ).run(reminder.pageId, reminder.blockId, reminder.fireAt);
  }

  /** Has this reminder fired here (null: there's no such reminder)? */
  reminderFired(reminder: Pick<Reminder, 'pageId' | 'blockId' | 'fireAt'>): boolean | null {
    const row = this.stmt(
      'SELECT fired FROM reminders WHERE page_id = ? AND block_id = ? AND fire_at = ?',
    ).get(reminder.pageId, reminder.blockId, reminder.fireAt) as { fired: number } | undefined;
    return row ? row.fired === 1 : null;
  }

  /** When the next unfired reminder is due, or `null` if none is pending. */
  nextReminderAt(): number | null {
    const row = this.stmt('SELECT MIN(fire_at) AS next FROM reminders WHERE fired = 0').get() as {
      next: number | null;
    };
    return row.next;
  }

  deleteReminders(pageId: string): void {
    this.stmt('DELETE FROM reminders WHERE page_id = ?').run(pageId);
  }

  // --- Settings -------------------------------------------------------------

  getSetting<T>(key: string): T | undefined {
    const row = this.stmt('SELECT value FROM settings WHERE key = ?').get(key) as
      { value: string } | undefined;
    return row ? (JSON.parse(row.value) as T) : undefined;
  }

  setSetting(key: string, value: unknown): void {
    this.stmt(
      'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value',
    ).run(key, JSON.stringify(value));
  }

  /** Every setting, for backups (except this device's sync settings: the token!). */
  listSettings(): Record<string, unknown> {
    const rows = this.stmt('SELECT key, value FROM settings').all() as {
      key: string;
      value: string;
    }[];
    return Object.fromEntries(
      rows
        .filter((row) => !isSyncSetting(row.key))
        .map((row) => [row.key, JSON.parse(row.value) as unknown]),
    );
  }

  deleteSetting(key: string): void {
    this.stmt('DELETE FROM settings WHERE key = ?').run(key);
  }

  close(): void {
    this.db.close();
  }
}
