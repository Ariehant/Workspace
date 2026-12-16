/**
 * Move a Notion workspace (what an integration's token can see) into this one, through
 * Notion's API: pages with their content, files, people, and databases with their
 * properties (formulas, relations, rollups, status groups) and rows.
 *
 * In four passes:
 * 1. Find everything: people, pages and data sources (`POST /search`), each data source's
 *    database and rows. Every object gets its id here, so links between them resolve.
 * 2. The page tree, from the top: each page's content is read, and its sub-pages and
 *    databases follow in the order they sit on it.
 * 3. The databases' properties: plain ones, then relations, rollups and formulas.
 * 4. The rows: values, then each row's own content.
 */
import {
  CUSTOM_EMOJI_NAME,
  FILE_ICON_PREFIX,
  addComment,
  addCustomEmoji,
  commentsDocId,
  createThread,
  getCustomEmoji,
  workspaceDataDoc,
  createPage,
  newId,
  setPageIcon,
  setPageOptions,
  setSyncedSource,
  upsertUser,
  type PageCover,
  type PageId,
} from '@workspace/core';
import {
  TITLE_PROPERTY_ID,
  addProperty,
  addRow,
  addView,
  deleteView,
  getRowMap,
  RowField,
  setMeta,
  updateView,
  deleteProperty,
  initDatabase,
  readDatabase,
  readProperties,
  renameProperty,
  setPropertyConfig,
  setRowPageFields,
  type Property,
  type RichSpan,
} from '@workspace/database';
import { appendContent, type JSONContent } from '@workspace/editor';
import * as Y from 'yjs';
import type { ImportOptions, ImportReport, ImportTarget } from '../import';
import { mimeOf } from '../paths';
import { blocks, type BlockContext } from './blocks';
import { NotionApiError, type NotionClient } from './client';
import { convertView, dashboardWidgets, type NotionView, type ViewContext } from './views';
import {
  cellValue,
  checkedFormula,
  formulaSource,
  planProperty,
  rollupCalculation,
  textOf,
  type PlannedProperty,
} from './properties';
import {
  notionId,
  plainText,
  type NotionBlockTree,
  type NotionDataSource,
  type NotionDatabase,
  type NotionFile,
  type NotionIcon,
  type NotionPage,
  type NotionParent,
  type NotionRichText,
  type NotionUser,
} from './types';

export interface NotionImportOptions extends ImportOptions {
  /** Largest file downloaded (bigger ones are left as links, or noted). */
  maxFileBytes?: number;
  /** Most blocks read from one page. */
  maxBlocks?: number;
  /** Stop early (the import was cancelled). */
  signal?: AbortSignal;
}

/** What a token can see, before importing (for "N pages, M databases found"). */
export interface NotionPreview {
  workspace: string | null;
  pages: number;
  databases: number;
}

export async function previewNotion(client: NotionClient): Promise<NotionPreview> {
  const me = await client.get<{ name?: string; bot?: { workspace_name?: string } }>('users/me');
  const found = await client.all<{ object: string; parent?: NotionParent; in_trash?: boolean }>(
    'POST',
    'search',
  );
  const live = found.filter((o) => !o.in_trash);
  return {
    workspace: me.bot?.workspace_name ?? null,
    pages: live.filter((o) => o.object === 'page' && !isRowParent(o.parent)).length,
    databases: live.filter((o) => o.object === 'data_source' || o.object === 'database').length,
  };
}

const isRowParent = (p: NotionParent | undefined) =>
  p?.type === 'data_source_id' || p?.type === 'database_id';

interface DataSourceItem {
  source: NotionDataSource;
  database: NotionDatabase | null;
  /** Our database page's id. */
  id: string;
  title: string;
  rows: NotionPage[];
  /** Notion property id → ours, and how its values are read. */
  props: Map<string, { id: string; mode: 'value' | 'text'; planned: PlannedProperty }>;
  doc: Y.Doc | null;
}

const titleOf = (page: NotionPage): string => {
  for (const value of Object.values(page.properties ?? {})) {
    if (value.type === 'title') return plainText(value.title as never);
  }
  return '';
};

const parentKey = (p: NotionParent | undefined): string | null => {
  if (!p) return null;
  switch (p.type) {
    case 'page_id':
      return notionId(String(p.page_id));
    case 'database_id':
      return notionId(String(p.database_id));
    case 'data_source_id':
      return notionId(String(p.data_source_id));
    case 'block_id':
      return notionId(String(p.block_id));
    default:
      return null;
  }
};

export async function importNotionApi(
  client: NotionClient,
  target: ImportTarget,
  options: NotionImportOptions,
): Promise<ImportReport> {
  const maxFile = options.maxFileBytes ?? 100 * 1024 * 1024;
  const maxBlocks = options.maxBlocks ?? 20_000;
  const warnings = new Set<string>();
  const warn = (m: string) => warnings.add(m);
  const stopped = () => {
    if (options.signal?.aborted) throw new NotionApiError('cancelled', 'The import was cancelled.');
  };
  let pages = 0;
  let databases = 0;
  let rows = 0;
  let files = 0;
  let templates = 0;
  let viewCount = 0;
  let comments = 0;
  let emoji = 0;
  const ws = target.workspace;

  // --- 1. Find everything ----------------------------------------------------------

  const users = new Map<string, string>();
  try {
    const list = await client.all<NotionUser>('GET', 'users');
    for (const u of list) {
      const id = newId();
      users.set(u.id, id);
      if (ws instanceof Y.Doc) upsertUser(ws, { id, name: u.name || u.person?.email || 'Someone' });
    }
  } catch (error) {
    if (!(error instanceof NotionApiError) || error.status !== 403) throw error;
    warn(
      "People weren't imported: give the integration “Read user information” to bring them across",
    );
  }
  const userOf = (id: string) => users.get(id) ?? null;

  const found = await client.all<{
    object: string;
    id: string;
    in_trash?: boolean;
    archived?: boolean;
  }>('POST', 'search');
  stopped();
  const live = found.filter((o) => !o.in_trash && !o.archived);
  const pagesById = new Map<string, NotionPage>();
  const sources = new Map<string, DataSourceItem>();
  const databasesById = new Map<string, NotionDatabase>();
  /** Notion id (page, data source, database) → our id. */
  const ids = new Map<string, string>();

  for (const o of live) {
    if (o.object === 'page') {
      const page = o as unknown as NotionPage;
      if (page.is_template) continue;
      if (!isRowParent(page.parent)) pagesById.set(notionId(page.id), page);
    }
  }
  const sourceIds = new Set<string>();
  for (const o of live) {
    if (o.object === 'data_source') sourceIds.add(notionId(o.id));
    if (o.object === 'database') {
      const db = o as unknown as NotionDatabase;
      for (const s of db.data_sources ?? []) sourceIds.add(notionId(s.id));
    }
  }
  const total = () => pagesById.size + [...sources.values()].reduce((n, s) => n + s.rows.length, 0);
  let done = 0;
  const progress = () => options.onProgress?.(done, Math.max(total(), done));

  const databaseOf = async (id: string): Promise<NotionDatabase | null> => {
    if (databasesById.has(id)) return databasesById.get(id)!;
    try {
      const db = await client.get<NotionDatabase>(`databases/${id}`);
      databasesById.set(id, db);
      return db;
    } catch (error) {
      if (error instanceof NotionApiError && error.status && error.status < 500) return null;
      throw error;
    }
  };

  for (const sourceId of sourceIds) {
    stopped();
    const source = await client.get<NotionDataSource>(`data_sources/${sourceId}`);
    if (source.in_trash) continue;
    const dbKey = parentKey(source.parent);
    const database = dbKey ? await databaseOf(dbKey) : null;
    const rowsOf = await client.all<NotionPage>('POST', `data_sources/${sourceId}/query`);
    const item: DataSourceItem = {
      source,
      database,
      id: newId(),
      title: plainText(source.title) || plainText(database?.title) || 'Untitled',
      rows: rowsOf.filter((r) => !r.in_trash && !r.archived && !r.is_template),
      props: new Map(),
      doc: null,
    };
    sources.set(sourceId, item);
    ids.set(sourceId, item.id);
    for (const row of item.rows) ids.set(notionId(row.id), newId());
    progress();
  }
  /** A database's data sources (the first one stands for the database). */
  const sourcesOfDatabase = new Map<string, DataSourceItem[]>();
  for (const item of sources.values()) {
    const key = item.database ? notionId(item.database.id) : notionId(item.source.id);
    const list = sourcesOfDatabase.get(key) ?? [];
    list.push(item);
    sourcesOfDatabase.set(key, list);
    if (!ids.has(key)) ids.set(key, item.id);
  }
  for (const id of pagesById.keys()) ids.set(id, newId());
  const idOf = (id: string) => ids.get(id) ?? null;

  // --- Helpers -----------------------------------------------------------------------

  const fileCache = new Map<string, string | null>();
  const storeFile = async (url: string, name: string): Promise<string | null> => {
    if (fileCache.has(url)) return fileCache.get(url)!;
    const bytes = await client.download(url, maxFile);
    let id: string | null = null;
    if (bytes) {
      id = target.storeFile(bytes, name, mimeOf(name));
      if (id) files++;
    }
    fileCache.set(url, id);
    return id;
  };
  /** In content: Notion's own files are downloaded; others stay links. */
  const contentFile = (url: string, name: string, hosted: boolean) =>
    hosted ? storeFile(url, name) : Promise.resolve(null);

  const iconOf = async (icon: NotionIcon | undefined): Promise<string | null> => {
    if (!icon) return null;
    if (icon.type === 'emoji') return icon.emoji;
    const url =
      icon.type === 'file'
        ? icon.file.url
        : icon.type === 'external'
          ? icon.external.url
          : icon.type === 'custom_emoji'
            ? icon.custom_emoji.url
            : undefined;
    if (!url) return null;
    const id = await storeFile(url, 'icon.png');
    return id ? `${FILE_ICON_PREFIX}${id}` : null;
  };

  const coverOf = async (cover: NotionFile | null | undefined): Promise<PageCover | null> => {
    if (!cover) return null;
    const url =
      cover.type === 'file'
        ? cover.file.url
        : cover.type === 'external'
          ? cover.external.url
          : null;
    if (!url) return null;
    // Notion's own gallery covers are relative to notion.so.
    const full = url.startsWith('/') ? `https://www.notion.so${url}` : url;
    const name = full.split('?')[0]!.split('/').pop() || 'cover.jpg';
    const id = await storeFile(full, /\.\w+$/.test(name) ? name : `${name}.jpg`);
    if (id) return { kind: 'file', value: id, positionY: 50 };
    return /^https?:\/\//.test(full) ? { kind: 'url', value: full, positionY: 50 } : null;
  };

  /** A block's children, all the way down (not into sub-pages and databases). */
  const treeOf = async (blockId: string, budget = { n: 0 }): Promise<NotionBlockTree[]> => {
    const list = await client.all<NotionBlockTree>('GET', `blocks/${blockId}/children`);
    for (const block of list) {
      budget.n++;
      if (budget.n > maxBlocks) break;
      if (block.has_children && block.type !== 'child_page' && block.type !== 'child_database') {
        block.children = await treeOf(block.id, budget);
      }
    }
    if (budget.n > maxBlocks)
      warn(`A page had more than ${maxBlocks} blocks: the rest were left out`);
    return list;
  };

  /** Sub-pages and databases on a page, in the order they sit. */
  const childrenIn = (tree: NotionBlockTree[], out: { type: string; id: string }[] = []) => {
    for (const b of tree) {
      if (b.type === 'child_page' || b.type === 'child_database')
        out.push({ type: b.type, id: notionId(b.id) });
      else if (b.children) childrenIn(b.children, out);
    }
    return out;
  };

  /**
   * Linked views on pages: database blocks whose rows are another database's. Each gets its
   * own set of views (`viewSet`), filled from Notion's views of that block.
   */
  const linkedViews = new Map<string, { source: string; viewSet: string }>();
  /** Notion's views of a database (or a linked block), read once; null: views can't be read. */
  const viewLists = new Map<string, NotionView[] | null>();
  let viewsUnreadable = false;
  const viewsOf = async (query: Record<string, string>): Promise<NotionView[] | null> => {
    const key = JSON.stringify(query);
    if (viewLists.has(key)) return viewLists.get(key)!;
    let list: NotionView[] | null = null;
    if (!viewsUnreadable) {
      try {
        const refs = await client.all<{ id: string }>('GET', 'views', query);
        list = [];
        for (const ref of refs) list.push(await client.get<NotionView>(`views/${ref.id}`));
      } catch (error) {
        if (!(error instanceof NotionApiError) || (error.status ?? 500) >= 500) throw error;
        viewsUnreadable = true;
        warn("Notion didn't share its database views, so each database came across with a table");
      }
    }
    viewLists.set(key, list);
    return list;
  };
  /** Which shared data source a database block on a page shows (a linked view), if any. */
  const findLinked = async (children: { type: string; id: string }[]) => {
    for (const child of children) {
      if (child.type !== 'child_database' || sourcesOfDatabase.has(child.id)) continue;
      if (linkedViews.has(child.id)) continue;
      const db = await databaseOf(child.id);
      let source = db?.data_sources?.map((s) => notionId(s.id)).find((s) => sources.has(s));
      if (!source) {
        const views = await viewsOf({ database_id: child.id });
        source = views
          ?.map((v) => (v.data_source_id ? notionId(v.data_source_id) : ''))
          .find((s) => sources.has(s));
      }
      if (source) linkedViews.set(child.id, { source, viewSet: newId() });
    }
  };
  const databaseNode = (blockId: string): JSONContent | null => {
    const items = sourcesOfDatabase.get(blockId);
    if (items?.[0]) {
      const inline = items[0].database?.is_inline ?? false;
      return inline
        ? { type: 'database', attrs: { pageId: items[0].id } }
        : { type: 'pageLink', attrs: { pageId: items[0].id } };
    }
    const linked = linkedViews.get(blockId);
    const item = linked ? sources.get(linked.source) : undefined;
    if (!item || !linked) return null;
    return { type: 'linkedDatabase', attrs: { databaseId: item.id, viewSet: linked.viewSet } };
  };

  const write = (id: string, content: JSONContent[]) => {
    if (!content.length) return;
    for (const type of appendContent(target.doc(id), content)) {
      warn(`Some “${type}” blocks couldn't be imported`);
    }
  };

  /** Synced blocks: the original's id → our shared doc (written the first time it's seen). */
  const syncedDocs = new Map<string, string>();
  const contextFor = (where: string, pageId: string): BlockContext => ({
    idOf,
    userOf,
    file: contentFile,
    database: databaseNode,
    customEmoji: (id) => emojiOf.get(notionId(id)) ?? null,
    synced: (original, content) => {
      let id = syncedDocs.get(original);
      if (!id) {
        id = newId();
        syncedDocs.set(original, id);
        const doc = target.doc(id);
        setSyncedSource(doc, pageId);
        write(id, content);
      }
      return id;
    },
    warn,
    where,
  });

  /** Notion's custom emoji, as the workspace's own (`:name:`); a name already taken is reused. */
  const emojiOf = new Map<string, { name: string; fileId: string }>();
  try {
    const list = await client.all<{ id: string; name: string; url: string }>(
      'GET',
      'custom_emojis',
    );
    const data = workspaceDataDoc(ws);
    for (const e of list) {
      const name = e.name
        .toLowerCase()
        .replace(/[^a-z0-9_-]+/g, '_')
        .slice(0, 32);
      if (!CUSTOM_EMOJI_NAME.test(name)) continue;
      const existing = getCustomEmoji(data, name);
      if (existing) {
        emojiOf.set(notionId(e.id), { name, fileId: existing.fileId });
        continue;
      }
      const fileId = await storeFile(e.url, `${name}.png`);
      if (!fileId) continue;
      addCustomEmoji(data, { name, fileId, by: null });
      emojiOf.set(notionId(e.id), { name, fileId });
      emoji++;
    }
  } catch (error) {
    if (!(error instanceof NotionApiError) || (error.status ?? 500) >= 500) throw error;
    // No custom emoji (or not shared): they stay as their :names:.
  }

  /** Comments: each discussion a thread on the page (or on a row's property), as written. */
  let commentsUnreadable = false;
  let someone: string | null = null;
  const commentsOn = async (
    notionPageId: string,
    pageId: string,
    propertyOf?: (id: string) => string | null,
  ) => {
    if (commentsUnreadable) return;
    let list: {
      discussion_id: string;
      created_time?: string;
      created_by?: { id: string };
      rich_text?: NotionRichText[];
      property_id?: string;
      display_name?: { resolved_name?: string | null };
    }[];
    try {
      list = await client.all('GET', 'comments', { block_id: notionPageId });
    } catch (error) {
      if (!(error instanceof NotionApiError) || (error.status ?? 500) >= 500) throw error;
      commentsUnreadable = true;
      warn("Comments weren't imported: give the integration “Read comments” to bring them across");
      return;
    }
    if (!list.length) return;
    const doc = target.doc(commentsDocId(pageId));
    const threads = new Map<string, string>();
    for (const c of list) {
      let author = c.created_by ? userOf(c.created_by.id) : null;
      if (!author) {
        if (!someone && ws instanceof Y.Doc) {
          someone = newId();
          upsertUser(ws, { id: someone, name: 'Someone in Notion' });
        }
        author = someone ?? 'notion';
      }
      const body = commentText(c.rich_text ?? []);
      const now = timeOf(c.created_time) ?? Date.now();
      const thread = threads.get(c.discussion_id);
      if (thread) addComment(doc, thread, author, body, now);
      else {
        const property = c.property_id && propertyOf ? propertyOf(c.property_id) : null;
        const anchor = property
          ? ({ kind: 'property', propertyId: property } as const)
          : ({ kind: 'page' } as const);
        threads.set(c.discussion_id, createThread(doc, { anchor, author, body, now }));
        comments++;
      }
    }
  };
  /** A comment's text: mentions of people as ours (`<@id>`), the rest as written. */
  const commentText = (rich: NotionRichText[]) =>
    rich
      .map((r) => {
        const user = r.type === 'mention' && r.mention?.user ? userOf(r.mention.user.id) : null;
        return user ? `<@${user}>` : (r.plain_text ?? r.text?.content ?? '');
      })
      .join('');

  // --- 2. The page tree ----------------------------------------------------------------

  const rootId: PageId = createPage(ws, {
    title: options.title,
    parentId: options.parentId ?? null,
  });
  const top: string[] = [];
  const placed = new Set<string>();
  /** Parent block → its page (pages inside toggles or columns), looked up as needed. */
  const blockPages = new Map<string, string | null>();
  const pageOfBlock = async (blockId: string): Promise<string | null> => {
    if (blockPages.has(blockId)) return blockPages.get(blockId)!;
    let key: string | null = blockId;
    let found: string | null = null;
    for (let hops = 0; key && hops < 20; hops++) {
      if (ids.has(key) && !blockPages.has(key)) {
        found = key;
        break;
      }
      try {
        const block = await client.get<{ parent: NotionParent }>(`blocks/${key}`);
        key = parentKey(block.parent);
      } catch {
        key = null;
      }
    }
    blockPages.set(blockId, found);
    return found;
  };

  const placeDatabase = async (key: string, parentId: string) => {
    if (placed.has(key)) return;
    placed.add(key);
    const items = sourcesOfDatabase.get(key) ?? [];
    for (const item of items) {
      const db = item.database;
      createPage(ws, {
        id: item.id,
        parentId,
        title: items.length > 1 ? item.title : plainText(db?.title) || item.title,
        kind: 'database',
      });
      databases++;
      if (parentId === rootId) top.push(item.id);
      const icon = await iconOf(db?.icon ?? item.source.icon);
      if (icon) setPageIcon(ws, item.id, icon);
      const cover = await coverOf(db?.cover);
      if (cover) setPageOptions(ws, item.id, { cover });
    }
    if (items.length > 1) {
      warn(
        `“${plainText(items[0]!.database?.title) || items[0]!.title}” has ${items.length} data sources: each came across as its own database`,
      );
    }
  };

  const placePage = async (key: string, parentId: string): Promise<void> => {
    if (placed.has(key)) return;
    placed.add(key);
    stopped();
    const page = pagesById.get(key)!;
    const id = ids.get(key)!;
    const title = titleOf(page) || 'Untitled';
    createPage(ws, {
      id,
      parentId,
      title,
      ...(timeOf(page.created_time) ? { now: timeOf(page.created_time) } : {}),
    });
    pages++;
    if (parentId === rootId) top.push(id);
    const icon = await iconOf(page.icon);
    if (icon) setPageIcon(ws, id, icon);
    const cover = await coverOf(page.cover);
    if (cover) setPageOptions(ws, id, { cover });
    const tree = await treeOf(page.id);
    const children = childrenIn(tree);
    await findLinked(children);
    write(id, await blocks(tree, contextFor(title, id)));
    await commentsOn(page.id, id);
    done++;
    progress();
    for (const child of children) {
      if (child.type === 'child_page' && pagesById.has(child.id)) await placePage(child.id, id);
      else if (child.type === 'child_database' && sourcesOfDatabase.has(child.id))
        await placeDatabase(child.id, id);
    }
  };

  /** Where something goes: its parent page if that was imported, else the import's page. */
  const homeOf = async (parent: NotionParent | undefined): Promise<string> => {
    let key = parentKey(parent);
    if (key && parent?.type === 'block_id') key = await pageOfBlock(key);
    if (!key) return rootId;
    if (pagesById.has(key)) {
      if (!placed.has(key)) await placePage(key, await homeOf(pagesById.get(key)!.parent));
      return ids.get(key)!;
    }
    // Under a row: next to its database.
    for (const item of sources.values()) {
      if (item.rows.some((r) => notionId(r.id) === key)) return item.id;
    }
    return rootId;
  };

  for (const key of pagesById.keys()) {
    if (!placed.has(key)) await placePage(key, await homeOf(pagesById.get(key)!.parent));
  }
  for (const [key, items] of sourcesOfDatabase) {
    if (!placed.has(key)) await placeDatabase(key, await homeOf(items[0]!.database?.parent));
  }

  // --- 3. Properties ---------------------------------------------------------------------

  for (const item of sources.values()) {
    const doc = target.doc(item.id);
    item.doc = doc;
    initDatabase(doc, { databaseId: item.id });
    doc.transact(() => {
      for (const p of readDatabase(doc).properties) {
        if (p.id !== TITLE_PROPERTY_ID) deleteProperty(doc, p.id);
      }
      for (const schema of Object.values(item.source.properties ?? {})) {
        const planned = planProperty(schema, warn, item.title);
        if (planned.type === 'title') {
          renameProperty(doc, TITLE_PROPERTY_ID, planned.name);
          item.props.set(schema.id, { id: TITLE_PROPERTY_ID, mode: 'value', planned });
          continue;
        }
        if (planned.pending) continue;
        const id = addProperty(doc, {
          name: planned.name,
          type: planned.type,
          config: planned.config,
        });
        item.props.set(schema.id, { id, mode: 'value', planned });
      }
    });
  }
  const pendingOf = (item: DataSourceItem, kind: PlannedProperty['pending']) =>
    Object.values(item.source.properties ?? {})
      .map((schema) => planProperty(schema, () => {}, item.title))
      .filter((p) => p.pending === kind);
  const asText = (item: DataSourceItem, planned: PlannedProperty, why: string) => {
    const id = addProperty(item.doc!, { name: planned.name, type: 'text', config: {} });
    item.props.set(planned.notionId, { id, mode: 'text', planned });
    warn(`“${planned.name}” in “${item.title}” came across as text: ${why}`);
  };

  // Relations: both sides exist now; two-way ones are paired after.
  const pairs: { item: DataSourceItem; id: string; synced: string; target: DataSourceItem }[] = [];
  for (const item of sources.values()) {
    for (const planned of pendingOf(item, 'relation')) {
      const raw = planned.raw ?? {};
      const targetKey = notionId(String(raw.data_source_id ?? raw.database_id ?? ''));
      const targetItem =
        sources.get(targetKey) ?? sourcesOfDatabase.get(targetKey)?.[0] ?? undefined;
      if (!targetItem) {
        asText(item, planned, "the database it links to isn't shared with the integration");
        continue;
      }
      const id = addProperty(item.doc!, {
        name: planned.name,
        type: 'relation',
        config: { databaseId: targetItem.id, syncedPropertyId: null, limitOne: false },
      });
      item.props.set(planned.notionId, { id, mode: 'value', planned });
      const synced = (raw.dual_property as { synced_property_id?: string } | undefined)
        ?.synced_property_id;
      if (synced) pairs.push({ item, id, synced, target: targetItem });
    }
  }
  for (const pair of pairs) {
    const other = pair.target.props.get(pair.synced);
    if (!other || other.mode !== 'value') continue;
    const property = readDatabase(pair.item.doc!).properties.find((p) => p.id === pair.id)!;
    setPropertyConfig(pair.item.doc!, pair.id, { ...property.config, syncedPropertyId: other.id });
  }

  // Rollups: through a relation of this database, to a property of the related one.
  for (const item of sources.values()) {
    for (const planned of pendingOf(item, 'rollup')) {
      const raw = planned.raw ?? {};
      const relationSchema = Object.values(item.source.properties).find(
        (s) => s.id === raw.relation_property_id || s.name === raw.relation_property_name,
      );
      const relation = relationSchema ? item.props.get(relationSchema.id) : undefined;
      const relationProperty = relation
        ? readDatabase(item.doc!).properties.find((p) => p.id === relation.id)
        : undefined;
      const targetItem = [...sources.values()].find(
        (s) => s.id === relationProperty?.config.databaseId,
      );
      const targetSchema = targetItem
        ? Object.values(targetItem.source.properties).find(
            (s) => s.id === raw.rollup_property_id || s.name === raw.rollup_property_name,
          )
        : undefined;
      const targetProperty = targetSchema ? targetItem!.props.get(targetSchema.id) : undefined;
      if (!relationProperty || relationProperty.type !== 'relation' || !targetProperty) {
        asText(item, planned, "its relation or the property it reads didn't come across");
        continue;
      }
      const id = addProperty(item.doc!, {
        name: planned.name,
        type: 'rollup',
        config: {
          relationId: relationProperty.id,
          targetPropertyId: targetProperty.id,
          calculation: rollupCalculation(raw.function),
        },
      });
      item.props.set(planned.notionId, { id, mode: 'value', planned });
    }
  }

  // Formulas last: they may read any property, formulas included (in Notion's order).
  for (const item of sources.values()) {
    const nameOf = (propertyId: string) => {
      const schema = Object.values(item.source.properties).find((s) => s.id === propertyId);
      return schema?.name.trim() || null;
    };
    const formulas = pendingOf(item, 'formula');
    // A formula can read one declared after it: add them all, then check each.
    const added: { planned: PlannedProperty; id: string; source: string }[] = [];
    for (const planned of formulas) {
      const source = formulaSource(String(planned.raw?.expression ?? ''), nameOf);
      const id = addProperty(item.doc!, {
        name: planned.name,
        type: 'formula',
        config: { expression: source },
      });
      item.props.set(planned.notionId, { id, mode: 'value', planned });
      added.push({ planned, id, source });
    }
    for (const { planned, id, source } of added) {
      const properties: Property[] = readDatabase(item.doc!).properties;
      if (checkedFormula(source, properties, id)) continue;
      // Not one our formulas read: kept as its results, with the expression noted.
      deleteProperty(item.doc!, id);
      item.props.delete(planned.notionId);
      asText(item, planned, `its formula needs changing to work here (${source.slice(0, 120)})`);
    }
  }

  // --- 3b. Views ---------------------------------------------------------------------------

  /** How a view finds our properties: by Notion's id or name, or a timestamp's type. */
  const viewContext = (item: DataSourceItem, where: string): ViewContext => {
    const properties = readDatabase(item.doc!).properties;
    return {
      property: (key) => {
        const schema = Object.values(item.source.properties).find(
          (s) => s.id === key || s.name === key || (key === 'title' && s.type === 'title'),
        );
        const mapped = schema ? item.props.get(schema.id) : undefined;
        if (mapped) return properties.find((p) => p.id === mapped.id) ?? null;
        const timestamp =
          key === 'created_time'
            ? 'createdTime'
            : key === 'last_edited_time'
              ? 'lastEditedTime'
              : null;
        return timestamp ? (properties.find((p) => p.type === timestamp) ?? null) : null;
      },
      userOf,
      warn,
      where,
    };
  };
  /** Notion's views → ours, in `viewSet`; the ids they got, by Notion's. */
  const addViews = (item: DataSourceItem, views: NotionView[], viewSet: string, where: string) => {
    const doc = item.doc!;
    const ctx = viewContext(item, where);
    const ours = new Map<string, string>();
    const dashboards: { view: NotionView; id: string }[] = [];
    for (const view of views) {
      if (view.data_source_id && notionId(view.data_source_id) !== notionId(item.source.id))
        continue;
      const converted = convertView(view, ctx);
      const listed = converted.config.properties;
      if (listed?.length) {
        // Notion said which properties this view shows; any it didn't name stay hidden.
        const named = new Set(listed.map((p) => p.id));
        for (const p of readProperties(doc))
          if (!named.has(p.id)) listed.push({ id: p.id, visible: false });
      }
      const id = addView(doc, { viewSet, ...converted });
      ours.set(notionId(view.id), id);
      if (converted.type === 'dashboard') dashboards.push({ view, id });
    }
    viewCount += ours.size;
    for (const { view, id } of dashboards) {
      const dashboard = dashboardWidgets(view, (v) => ours.get(notionId(v)) ?? null, ctx);
      updateView(doc, id, { dashboard });
    }
    return ours.size;
  };
  for (const item of sources.values()) {
    stopped();
    const doc = item.doc!;
    const before = readDatabase(doc).views.map((v) => v.id);
    const shared = item.database && sourcesOfDatabase.get(notionId(item.database.id))?.length === 1;
    const views = await viewsOf(
      shared ? { database_id: item.database!.id } : { data_source_id: item.source.id },
    );
    // Ours replace the table every new database starts with.
    if (views && addViews(item, views, item.id, item.title) > 0) {
      for (const id of before) deleteView(doc, id);
    }
  }
  for (const [blockId, linked] of linkedViews) {
    const item = sources.get(linked.source);
    const views = item ? await viewsOf({ database_id: blockId }) : null;
    if (item && views) addViews(item, views, linked.viewSet, `a view of ${item.title}`);
  }

  // --- 4. Rows ---------------------------------------------------------------------------

  const rowOf = (id: string) => ids.get(id) ?? null;
  /** A page's property values (a row's, or a template's), as our row takes them. */
  const valuesOf = async (item: DataSourceItem, page: NotionPage) => {
    const doc = item.doc!;
    const values: Record<string, unknown> = {};
    const rich: Record<string, RichSpan[]> = {};
    const properties = readDatabase(doc).properties;
    for (const value of Object.values(page.properties ?? {})) {
      const mapped = item.props.get(value.id);
      if (!mapped || mapped.id === TITLE_PROPERTY_ID) continue;
      if (mapped.mode === 'text') {
        const text = textOf(value);
        if (text) values[mapped.id] = text;
        continue;
      }
      const property = properties.find((p) => p.id === mapped.id);
      if (!property) continue;
      const cell = await cellValue(property, value, { rowOf, userOf, file: storeFile });
      if (!cell) continue;
      if (cell.newOptions) {
        const options = [...(property.config.options ?? []), ...cell.newOptions];
        setPropertyConfig(doc, property.id, { ...property.config, options });
        property.config = { ...property.config, options };
      }
      values[mapped.id] = cell.value;
      if (cell.rich) rich[mapped.id] = cell.rich;
    }
    return { values, rich };
  };
  /** A page's icon, cover and content onto row `rowId`. */
  const rowPage = async (item: DataSourceItem, page: NotionPage, rowId: string) => {
    const icon = await iconOf(page.icon);
    const cover = await coverOf(page.cover);
    if (icon || cover)
      setRowPageFields(
        item.doc!,
        rowId,
        { ...(icon ? { icon } : {}), ...(cover ? { cover } : {}) },
        null,
      );
    const tree = await treeOf(page.id);
    await findLinked(childrenIn(tree));
    write(rowId, await blocks(tree, contextFor(titleOf(page) || item.title, rowId)));
  };
  for (const item of sources.values()) {
    const doc = item.doc!;
    for (const row of item.rows) {
      stopped();
      const rowId = ids.get(notionId(row.id))!;
      const { values, rich } = await valuesOf(item, row);
      const createdBy = (row as unknown as { created_by?: { id: string } }).created_by?.id;
      addRow(doc, {
        actor: createdBy ? userOf(createdBy) : null,
        id: rowId,
        title: titleOf(row),
        values,
        rich,
        ...(timeOf(row.created_time) ? { now: timeOf(row.created_time) } : {}),
      });
      rows++;
      await rowPage(item, row, rowId);
      await commentsOn(row.id, rowId, (id) => item.props.get(id)?.id ?? null);
      done++;
      progress();
    }
  }

  // --- 5. Templates ------------------------------------------------------------------------

  for (const item of sources.values()) {
    stopped();
    let list: { id: string; name?: string; is_default?: boolean }[];
    try {
      list = await client.all('GET', `data_sources/${item.source.id}/templates`, {}, 'templates');
    } catch (error) {
      if (!(error instanceof NotionApiError) || (error.status ?? 500) >= 500) throw error;
      warn("Notion didn't share database templates, so they didn't come across");
      break;
    }
    const doc = item.doc!;
    for (const t of list) {
      let page: NotionPage;
      try {
        page = await client.get<NotionPage>(`pages/${t.id}`);
      } catch (error) {
        if (!(error instanceof NotionApiError) || (error.status ?? 500) >= 500) throw error;
        warn(`The template “${t.name ?? 'Untitled'}” in “${item.title}” couldn't be read`);
        continue;
      }
      const id = newId();
      const { values, rich } = await valuesOf(item, page);
      addRow(doc, { actor: null, id, title: titleOf(page) || t.name || '', values, rich });
      getRowMap(doc, id).set(RowField.template, true);
      if (t.is_default) setMeta(doc, { defaultTemplateId: id });
      templates++;
      await rowPage(item, page, id);
    }
  }

  // The import's page lists what came across at the top.
  write(
    rootId,
    top.map((pageId) => ({ type: 'pageLink', attrs: { pageId } })),
  );
  return {
    rootId,
    pages,
    databases,
    rows,
    files,
    views: viewCount,
    templates,
    comments,
    emoji,
    warnings: [...warnings],
  };
}

/** A Notion timestamp as milliseconds, or undefined when it's missing or can't be read. */
function timeOf(iso: string | null | undefined): number | undefined {
  const t = iso ? Date.parse(iso) : NaN;
  return Number.isFinite(t) ? t : undefined;
}
