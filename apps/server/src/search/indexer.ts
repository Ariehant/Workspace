/**
 * Keeps each workspace's search index (the links between pages, for backlinks, and which
 * docs show which attachments, for downloads) up to date by following its update log: it
 * remembers how far it got (`search_state`), and on each run re-reads the docs changed
 * since then (their merged state) and indexes them with the same pure functions the
 * desktop uses. Restarts, catch-ups and compactions need nothing special.
 */
import {
  MEMBERS_DOC_ID,
  WORKSPACE_DOC_ID,
  isCommentsDocId,
  isProjectionDocId,
  readLinks,
  isInTrash,
  listPages,
  pageText,
  userNames,
} from '@workspace/core';
import {
  hasRules,
  hiddenProperties,
  isDatabaseDoc,
  readDatabase,
  readRowTasks,
  rowPropertiesText,
} from '@workspace/database';
import type { PgStore } from '@workspace/storage-remote';
import * as Y from 'yjs';
import { fileHashesIn } from '../files/refs';

export interface IndexerOptions {
  /** Wait this long after a change before indexing (edits come in bursts). */
  delayMs?: number;
  onError?: (error: unknown, workspaceId: string) => void;
}

/** The workspace doc, or a scope's own tree (`tree:<scope id>`). */
const isTreeDoc = (docId: string) => docId === WORKSPACE_DOC_ID || docId.startsWith('tree:');

/** Docs read per step (a large catch-up is indexed in several). */
const BATCH = 2000;

export class Indexer {
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly running = new Map<string, Promise<void>>();
  private readonly again = new Set<string>();
  private closed = false;
  private readonly delayMs: number;

  constructor(
    private readonly store: PgStore,
    private readonly options: IndexerOptions = {},
  ) {
    this.delayMs = options.delayMs ?? 1000;
  }

  /** Index every workspace that's behind its log (at startup). */
  async catchUp(): Promise<void> {
    for (const id of await this.store.search.behind()) this.schedule(id, 0);
  }

  /** A workspace's log grew: index it soon. */
  schedule(workspaceId: string, delayMs = this.delayMs): void {
    if (this.closed || this.timers.has(workspaceId)) return;
    const timer = setTimeout(() => {
      this.timers.delete(workspaceId);
      void this.run(workspaceId);
    }, delayMs);
    timer.unref?.();
    this.timers.set(workspaceId, timer);
  }

  /** Index a workspace now (one run at a time per workspace). Resolves when up to date. */
  run(workspaceId: string): Promise<void> {
    const current = this.running.get(workspaceId);
    if (current) {
      this.again.add(workspaceId);
      return current;
    }
    const job = (async () => {
      try {
        do {
          this.again.delete(workspaceId);
          await this.indexWorkspace(workspaceId);
        } while (this.again.has(workspaceId) && !this.closed);
      } catch (error) {
        this.options.onError?.(error, workspaceId);
      } finally {
        this.running.delete(workspaceId);
      }
    })();
    this.running.set(workspaceId, job);
    return job;
  }

  /** Stop scheduling; wait for runs in progress. */
  async close(): Promise<void> {
    this.closed = true;
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
    await Promise.all(this.running.values());
  }

  private async indexWorkspace(workspaceId: string) {
    const { search } = this.store;
    for (;;) {
      const from = await search.indexedSeq(workspaceId);
      const { docIds, lastSeq } = await search.changedSince(workspaceId, from, BATCH);
      if (docIds.length === 0) return;
      // Page trees first: they say which docs are pages.
      const ordered = [...docIds.filter(isTreeDoc), ...docIds.filter((id) => !isTreeDoc(id))];
      const users = { names: null as ReadonlyMap<string, string> | null };
      for (const docId of ordered) {
        if (this.closed) return;
        await this.indexDoc(workspaceId, docId, users);
      }
      await search.setIndexedSeq(workspaceId, lastSeq);
    }
  }

  /** Index one doc again now (e.g. a database whose row and field rules changed). */
  async reindex(workspaceId: string, docId: string): Promise<void> {
    await this.indexDoc(workspaceId, docId, { names: null });
  }

  private async indexDoc(
    workspaceId: string,
    docId: string,
    users: { names: ReadonlyMap<string, string> | null },
  ): Promise<void> {
    const { search } = this.store;
    // A restricted person's copy of a database: the database itself is indexed.
    if (isProjectionDocId(docId)) return;
    const doc = await this.load(workspaceId, docId);
    // The attachments it shows (any kind of doc): who may read it may fetch them.
    await this.store.setDocFiles(workspaceId, docId, doc ? fileHashesIn(doc) : []);
    if (!doc) return;
    try {
      if (isTreeDoc(docId)) {
        // A scope's tree: its pages are searchable by whoever may read the scope.
        await search.setPages(
          workspaceId,
          await this.store.scopes.placementOf(workspaceId, docId),
          listPages(doc).map((p) => ({
            id: p.id,
            title: p.title,
            icon: p.icon,
            inTrash: isInTrash(doc, p.id),
            updatedAt: p.updatedAt,
            createdAt: p.createdAt,
            createdBy: p.createdBy ?? null,
          })),
        );
      } else if (isDatabaseDoc(doc)) {
        users.names ??= await this.users(workspaceId);
        const names = users.names;
        const db = readDatabase(doc);
        // Row and field rules: what's hidden from anyone isn't searchable by anyone
        // (results are only rows the searcher may read, but a match would tell).
        const rules = await this.store.databaseRules.get(workspaceId, docId);
        const hidden = hasRules(rules) ? hiddenProperties(db.properties, rules) : null;
        const searchable = hidden ? db.properties.filter((p) => !hidden.has(p.id)) : db.properties;
        await search.setRows(
          workspaceId,
          docId,
          await this.store.scopes.placementOf(workspaceId, docId),
          db.rows.map((row) => ({
            id: row.id,
            title: row.title,
            icon: row.icon,
            // Templates aren't search results (as on the desktop).
            inTrash: row.trashedAt !== null || row.isTemplate,
            updatedAt: row.updatedAt,
            createdAt: row.createdAt,
            createdBy: row.createdBy,
            props: rowPropertiesText(row, searchable, { users: names }),
          })),
        );
        // My tasks: who each row is assigned to (the route hides what row rules hide).
        await search.setRowTasks(
          workspaceId,
          docId,
          readRowTasks(db).flatMap((task) =>
            task.people.map(({ userId, propertyId }) => ({
              rowId: task.rowId,
              userId,
              personProperty: propertyId,
              due: task.due,
              dueProperty: task.dueProperty,
              done: task.done,
              doneProperty: task.doneProperty,
              status: task.status,
              statusProperty: task.statusProperty,
            })),
          ),
        );
      } else if (!isCommentsDocId(docId)) {
        await search.setBody(workspaceId, docId, pageText(doc));
        // Links in its content (backlinks), with the same function the desktop uses.
        await this.store.pages.setLinks(workspaceId, docId, readLinks(doc));
      }
    } finally {
      doc.destroy();
    }
  }

  private async load(workspaceId: string, docId: string): Promise<Y.Doc | null> {
    const state = await this.store.docState(workspaceId, docId);
    if (!state) return null;
    const doc = new Y.Doc();
    Y.applyUpdate(doc, state);
    return doc;
  }

  private async users(workspaceId: string): Promise<ReadonlyMap<string, string>> {
    const doc = await this.load(workspaceId, WORKSPACE_DOC_ID);
    const members = await this.load(workspaceId, MEMBERS_DOC_ID);
    try {
      return userNames(doc, members);
    } finally {
      doc?.destroy();
      members?.destroy();
    }
  }
}
