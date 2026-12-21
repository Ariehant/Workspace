import type pg from 'pg';

/** Quick find's filters and sorting (the same shape as `SearchOptions` in `@workspace/core`). */
export interface SearchFilters {
  titlesOnly?: boolean;
  /** Page trees (each scope's `tree_doc`). */
  trees?: string[];
  editedAfter?: number;
  createdBy?: string;
  /** A page: only it and what's inside it (`underIds`, sent by the client). */
  under?: string;
  underIds?: string[];
  sort?: 'relevance' | 'edited' | 'created';
}

const hasFilters = (o: SearchFilters) =>
  Boolean(
    o.titlesOnly ||
    o.trees?.length ||
    o.editedAfter !== undefined ||
    o.createdBy ||
    o.under ||
    (o.sort && o.sort !== 'relevance'),
  );

export interface IndexedPage {
  id: string;
  title: string;
  icon: string | null;
  inTrash: boolean;
  updatedAt: number;
  createdAt?: number;
  /** Who made it, when known. */
  createdBy?: string | null;
}

export interface IndexedRow extends IndexedPage {
  /** Text of the row's properties. */
  props: string;
}

/** One row assigned to one person, as the indexer stores it. */
export interface IndexedRowTask {
  rowId: string;
  userId: string;
  personProperty: string;
  due: string | null;
  dueProperty: string | null;
  done: boolean;
  doneProperty: string | null;
  status: string | null;
  statusProperty: string | null;
}

/** A row assigned to someone, with its title and database's (My tasks). */
export interface StoredRowTask extends Omit<IndexedRowTask, 'userId'> {
  databaseId: string;
  title: string;
  icon: string | null;
  databaseTitle: string;
}

export interface SearchHit {
  id: string;
  title: string;
  icon: string | null;
  /** For a database row, its database; null for pages. */
  databaseId: string | null;
  /** The matching excerpt, hits wrapped in `[` `]` (like the desktop's quick find). */
  snippet: string;
  createdAt: number | null;
  updatedAt: number;
}

/**
 * Turn typed text into a prefix query on every word (`robo arm` → `robo:* & arm:*`). With
 * `titlesOnly`, each word must be in the title (weight A: `robo:*A`).
 */
export function toTsQuery(input: string, titlesOnly = false): string | null {
  const words = input.toLowerCase().match(/[\p{L}\p{N}_]+/gu);
  if (!words) return null;
  return words
    .slice(0, 20)
    .map((w) => `${w}:*${titlesOnly ? 'A' : ''}`)
    .join(' & ');
}

/** The full-text search index of each workspace (see migration 3). */
export class SearchIndex {
  constructor(private readonly pool: pg.Pool) {}

  async indexedSeq(workspaceId: string): Promise<number> {
    const { rows } = await this.pool.query<{ indexed_seq: number }>(
      'SELECT indexed_seq FROM search_state WHERE workspace_id = $1',
      [workspaceId],
    );
    return rows[0]?.indexed_seq ?? 0;
  }

  async setIndexedSeq(workspaceId: string, seq: number): Promise<void> {
    await this.pool.query(
      `INSERT INTO search_state (workspace_id, indexed_seq) VALUES ($1, $2)
       ON CONFLICT (workspace_id) DO UPDATE SET indexed_seq = greatest(search_state.indexed_seq, excluded.indexed_seq)`,
      [workspaceId, seq],
    );
  }

  /** Workspaces whose index is behind their log. */
  async behind(): Promise<string[]> {
    const { rows } = await this.pool.query<{ id: string }>(
      `SELECT w.id FROM workspaces w LEFT JOIN search_state s ON s.workspace_id = w.id
       WHERE w.last_seq > coalesce(s.indexed_seq, 0)`,
    );
    return rows.map((r) => r.id);
  }

  /** Docs changed in the log after `seq` (distinct), and the newest seq seen. */
  async changedSince(
    workspaceId: string,
    seq: number,
    limit = 5000,
  ): Promise<{ docIds: string[]; lastSeq: number }> {
    const { rows } = await this.pool.query<{ doc_id: string; seq: number }>(
      `SELECT doc_id, seq FROM doc_updates WHERE workspace_id = $1 AND seq > $2
       ORDER BY seq LIMIT $3`,
      [workspaceId, seq, limit],
    );
    return {
      docIds: [...new Set(rows.map((r) => r.doc_id))],
      lastSeq: rows.length ? rows[rows.length - 1]!.seq : seq,
    };
  }

  /** The workspace's pages (from its page tree); pages no longer there are removed. */
  /** The pages of one scope's tree (pages it no longer lists are forgotten). */
  async setPages(workspaceId: string, scopeId: string | null, pages: IndexedPage[]): Promise<void> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(
        `INSERT INTO search_index (workspace_id, id, kind, database_id, title, icon, in_trash, updated_at, scope_id,
           created_at, created_by)
         SELECT $1, id, 'page', NULL, title, icon, in_trash, updated_at, $7, created_at, created_by
         FROM unnest($2::text[], $3::text[], $4::text[], $5::boolean[], $6::bigint[], $8::bigint[],
           $9::text[])
           AS t(id, title, icon, in_trash, updated_at, created_at, created_by)
         ON CONFLICT (workspace_id, id) DO UPDATE SET kind = 'page', database_id = NULL,
           title = excluded.title, icon = excluded.icon, in_trash = excluded.in_trash,
           updated_at = excluded.updated_at, scope_id = excluded.scope_id,
           created_at = excluded.created_at, created_by = excluded.created_by`,
        [
          workspaceId,
          pages.map((p) => p.id),
          pages.map((p) => p.title),
          pages.map((p) => p.icon),
          pages.map((p) => p.inTrash),
          pages.map((p) => Math.round(p.updatedAt)),
          scopeId,
          pages.map((p) => (p.createdAt === undefined ? null : Math.round(p.createdAt))),
          pages.map((p) => p.createdBy ?? null),
        ],
      );
      await client.query(
        `DELETE FROM search_index WHERE workspace_id = $1 AND kind = 'page'
           AND scope_id IS NOT DISTINCT FROM $3 AND NOT (id = ANY($2::text[]))`,
        [workspaceId, pages.map((p) => p.id), scopeId],
      );
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      throw error;
    } finally {
      client.release();
    }
  }

  /** A database's rows; rows no longer in it are removed. */
  /** A database's rows (in the database's scope). */
  async setRows(
    workspaceId: string,
    databaseId: string,
    scopeId: string | null,
    rows: IndexedRow[],
  ): Promise<void> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(
        `INSERT INTO search_index (workspace_id, id, kind, database_id, title, icon, props, in_trash, updated_at, scope_id,
           created_at, created_by)
         SELECT $1, id, 'row', $2, title, icon, props, in_trash, updated_at, $9, created_at, created_by
         FROM unnest($3::text[], $4::text[], $5::text[], $6::text[], $7::boolean[], $8::bigint[],
           $10::bigint[], $11::text[])
           AS t(id, title, icon, props, in_trash, updated_at, created_at, created_by)
         ON CONFLICT (workspace_id, id) DO UPDATE SET kind = 'row', database_id = $2,
           title = excluded.title, icon = excluded.icon, props = excluded.props,
           in_trash = excluded.in_trash, updated_at = excluded.updated_at,
           scope_id = excluded.scope_id, created_at = excluded.created_at,
           created_by = excluded.created_by`,
        [
          workspaceId,
          databaseId,
          rows.map((r) => r.id),
          rows.map((r) => r.title),
          rows.map((r) => r.icon),
          rows.map((r) => r.props),
          rows.map((r) => r.inTrash),
          rows.map((r) => Math.round(r.updatedAt)),
          scopeId,
          rows.map((r) => (r.createdAt === undefined ? null : Math.round(r.createdAt))),
          rows.map((r) => r.createdBy ?? null),
        ],
      );
      await client.query(
        `DELETE FROM search_index WHERE workspace_id = $1 AND kind = 'row' AND database_id = $2
           AND NOT (id = ANY($3::text[]))`,
        [workspaceId, databaseId, rows.map((r) => r.id)],
      );
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      throw error;
    } finally {
      client.release();
    }
  }

  /** Who a database's rows are assigned to (replaces the database's earlier entries). */
  async setRowTasks(
    workspaceId: string,
    databaseId: string,
    tasks: readonly IndexedRowTask[],
  ): Promise<void> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('DELETE FROM row_tasks WHERE workspace_id = $1 AND database_id = $2', [
        workspaceId,
        databaseId,
      ]);
      if (tasks.length > 0) {
        await client.query(
          `INSERT INTO row_tasks (workspace_id, database_id, row_id, user_id, person_property, due,
             due_property, done, done_property, status, status_property)
           SELECT $1, $2, * FROM unnest($3::text[], $4::text[], $5::text[], $6::text[], $7::text[],
             $8::boolean[], $9::text[], $10::text[], $11::text[])
           ON CONFLICT (workspace_id, row_id, user_id) DO NOTHING`,
          [
            workspaceId,
            databaseId,
            tasks.map((t) => t.rowId),
            tasks.map((t) => t.userId),
            tasks.map((t) => t.personProperty),
            tasks.map((t) => t.due),
            tasks.map((t) => t.dueProperty),
            tasks.map((t) => t.done),
            tasks.map((t) => t.doneProperty),
            tasks.map((t) => t.status),
            tasks.map((t) => t.statusProperty),
          ],
        );
      }
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      throw error;
    } finally {
      client.release();
    }
  }

  /**
   * The rows assigned to `userId` (not trashed, nor in a trashed database), dated ones first.
   * With `scopes`, only rows in those scopes (what the person may read).
   */
  async myTasks(
    workspaceId: string,
    userId: string,
    options: { includeDone: boolean; scopes: readonly string[] | null; limit: number },
  ): Promise<StoredRowTask[]> {
    const { rows } = await this.pool.query<{
      row_id: string;
      database_id: string;
      person_property: string;
      due: string | null;
      due_property: string | null;
      done: boolean;
      done_property: string | null;
      status: string | null;
      status_property: string | null;
      title: string | null;
      icon: string | null;
      database_title: string | null;
    }>(
      `SELECT t.row_id, t.database_id, t.person_property, t.due, t.due_property, t.done,
              t.done_property, t.status, t.status_property, r.title, r.icon, d.title AS database_title
         FROM row_tasks t
         JOIN search_index r ON r.workspace_id = t.workspace_id AND r.id = t.row_id
         LEFT JOIN search_index d ON d.workspace_id = t.workspace_id AND d.id = t.database_id
        WHERE t.workspace_id = $1 AND t.user_id = $2 AND ($3 OR NOT t.done)
          AND NOT r.in_trash AND NOT coalesce(d.in_trash, false)
          AND ($4::uuid[] IS NULL OR r.scope_id = ANY($4::uuid[]))
        ORDER BY t.due IS NULL, t.due, r.title
        LIMIT $5`,
      [workspaceId, userId, options.includeDone, options.scopes, options.limit],
    );
    return rows.map((r) => ({
      rowId: r.row_id,
      databaseId: r.database_id,
      personProperty: r.person_property,
      due: r.due,
      dueProperty: r.due_property,
      done: r.done,
      doneProperty: r.done_property,
      status: r.status,
      statusProperty: r.status_property,
      title: r.title ?? '',
      icon: r.icon,
      databaseTitle: r.database_title ?? '',
    }));
  }

  /** The text content of a page or row (which may not be known yet: then it waits). */
  async setBody(workspaceId: string, id: string, body: string): Promise<void> {
    await this.pool.query(
      `INSERT INTO search_index (workspace_id, id, body) VALUES ($1, $2, $3)
       ON CONFLICT (workspace_id, id) DO UPDATE SET body = excluded.body`,
      [workspaceId, id, body],
    );
  }

  /**
   * Pages and rows matching every word (by prefix), best first; trash left out. With
   * `scopes`, only pages and rows in those scopes (what the person may read). Quick find's
   * filters and sorting are `options`; with an empty query and a filter or sort, the pages
   * that match are listed (no snippet).
   */
  async search(
    workspaceId: string,
    text: string,
    limit = 20,
    scopes: readonly string[] | null = null,
    options: SearchFilters = {},
  ): Promise<SearchHit[]> {
    const query = toTsQuery(text, options.titlesOnly);
    const listing = !query && !text.trim() && hasFilters(options);
    if (!query && !listing) return [];
    const params: unknown[] = [workspaceId, query ?? '', limit, scopes];
    const where = [
      's.workspace_id = $1',
      's.kind IS NOT NULL',
      'NOT s.in_trash',
      '($4::uuid[] IS NULL OR s.scope_id = ANY($4::uuid[]))',
      `NOT EXISTS (
         SELECT 1 FROM search_index d
         WHERE d.workspace_id = s.workspace_id AND d.id = s.database_id AND d.in_trash
       )`,
    ];
    if (query) where.push('s.tsv @@ q');
    if (options.trees?.length) {
      params.push(options.trees);
      where.push(`s.scope_id IN (
        SELECT id FROM scopes WHERE workspace_id = $1 AND tree_doc = ANY($${params.length}::text[])
      )`);
    }
    if (options.under) {
      // The ids the client sent (the page and everything inside it); rows by their database.
      params.push(options.underIds?.length ? options.underIds : [options.under]);
      where.push(
        `(s.id = ANY($${params.length}::text[]) OR s.database_id = ANY($${params.length}::text[]))`,
      );
    }
    if (options.editedAfter !== undefined) {
      params.push(Math.round(options.editedAfter));
      where.push(`s.updated_at >= $${params.length}`);
    }
    if (options.createdBy) {
      params.push(options.createdBy);
      where.push(`s.created_by = $${params.length}`);
    }
    const order =
      options.sort === 'edited'
        ? 's.updated_at DESC'
        : options.sort === 'created'
          ? 's.created_at DESC NULLS LAST, s.updated_at DESC'
          : query
            ? 'ts_rank(s.tsv, q) DESC, s.updated_at DESC'
            : 's.updated_at DESC';
    const snippet = query
      ? `ts_headline('simple', concat_ws(' ', s.title, nullif(s.props, ''), nullif(left(s.body, 100000), '')), q,
           'StartSel=[, StopSel=], MaxWords=14, MinWords=6, MaxFragments=1, FragmentDelimiter=…')`
      : "''";
    const { rows } = await this.pool.query<{
      id: string;
      title: string;
      icon: string | null;
      database_id: string | null;
      snippet: string;
      created_at: string | null;
      updated_at: string;
    }>(
      `SELECT s.id, s.title, s.icon, s.database_id, s.created_at, s.updated_at,
         ${snippet} AS snippet
       FROM search_index s, (SELECT CASE WHEN $2 = '' THEN NULL ELSE to_tsquery('simple', $2) END AS q) t
       WHERE ${where.join(' AND ')}
       ORDER BY ${order}
       LIMIT $3`,
      params,
    );
    return rows.map((r) => ({
      id: r.id,
      title: r.title,
      icon: r.icon,
      databaseId: r.database_id,
      snippet: r.snippet,
      createdAt: r.created_at === null ? null : Number(r.created_at),
      updatedAt: Number(r.updated_at),
    }));
  }

  /** Where a page lives: databaseId null for a workspace page; null if unknown. */
  async locate(
    workspaceId: string,
    id: string,
    scopes: readonly string[] | null = null,
  ): Promise<{ databaseId: string | null } | null> {
    const { rows } = await this.pool.query<{ kind: string; database_id: string | null }>(
      `SELECT kind, database_id FROM search_index
       WHERE workspace_id = $1 AND id = $2 AND kind IS NOT NULL
         AND ($3::uuid[] IS NULL OR scope_id = ANY($3::uuid[]))`,
      [workspaceId, id, scopes],
    );
    const row = rows[0];
    return row ? { databaseId: row.kind === 'row' ? row.database_id : null } : null;
  }

  /**
   * What the index knows of a page or row, whoever asks (for access requests: the scope it's
   * in, never shown to someone who can't read it).
   */
  async entry(
    workspaceId: string,
    id: string,
  ): Promise<{ scopeId: string | null; databaseId: string | null; title: string } | null> {
    const { rows } = await this.pool.query<{
      kind: string;
      database_id: string | null;
      scope_id: string | null;
      title: string;
    }>(
      `SELECT kind, database_id, scope_id, title FROM search_index
       WHERE workspace_id = $1 AND id = $2 AND kind IS NOT NULL`,
      [workspaceId, id],
    );
    const row = rows[0];
    if (!row) return null;
    return {
      scopeId: row.scope_id,
      databaseId: row.kind === 'row' ? row.database_id : null,
      title: row.title,
    };
  }

  /** Forget a workspace's index (to rebuild it). */
  async clear(workspaceId: string): Promise<void> {
    await this.pool.query('DELETE FROM search_index WHERE workspace_id = $1', [workspaceId]);
    await this.pool.query('DELETE FROM search_state WHERE workspace_id = $1', [workspaceId]);
    await this.pool.query('DELETE FROM row_tasks WHERE workspace_id = $1', [workspaceId]);
  }
}
