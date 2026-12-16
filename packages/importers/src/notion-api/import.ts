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
  FILE_ICON_PREFIX,
  createPage,
  newId,
  setPageIcon,
  setPageOptions,
  upsertUser,
  type PageCover,
  type PageId,
} from '@workspace/core';
import {
  TITLE_PROPERTY_ID,
  addProperty,
  addRow,
  deleteProperty,
  initDatabase,
  readDatabase,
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

  /** A linked view on a page: a database block whose data comes from another database. */
  const linkedViews = new Map<string, string>();
  const databaseNode = (blockId: string): JSONContent | null => {
    const items = sourcesOfDatabase.get(blockId);
    if (items?.[0]) {
      const inline = items[0].database?.is_inline ?? false;
      return inline
        ? { type: 'database', attrs: { pageId: items[0].id } }
        : { type: 'pageLink', attrs: { pageId: items[0].id } };
    }
    const source = linkedViews.get(blockId);
    const item = source ? sources.get(source) : undefined;
    if (!item) return null;
    return { type: 'linkedDatabase', attrs: { databaseId: item.id, viewSet: newId() } };
  };

  const write = (id: string, content: JSONContent[]) => {
    if (!content.length) return;
    for (const type of appendContent(target.doc(id), content)) {
      warn(`Some “${type}” blocks couldn't be imported`);
    }
  };

  const contextFor = (where: string): BlockContext => ({
    idOf,
    userOf,
    file: contentFile,
    database: databaseNode,
    warn,
    where,
  });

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
      ...(page.created_time ? { now: Date.parse(page.created_time) } : {}),
    });
    pages++;
    if (parentId === rootId) top.push(id);
    const icon = await iconOf(page.icon);
    if (icon) setPageIcon(ws, id, icon);
    const cover = await coverOf(page.cover);
    if (cover) setPageOptions(ws, id, { cover });
    const tree = await treeOf(page.id);
    const children = childrenIn(tree);
    // Linked views: database blocks that aren't a shared database of their own.
    for (const child of children) {
      if (child.type !== 'child_database' || sourcesOfDatabase.has(child.id)) continue;
      const db = await databaseOf(child.id);
      const source = db?.data_sources?.map((s) => notionId(s.id)).find((s) => sources.has(s));
      if (source) linkedViews.set(child.id, source);
    }
    write(id, await blocks(tree, contextFor(title)));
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

  // --- 4. Rows ---------------------------------------------------------------------------

  const rowOf = (id: string) => ids.get(id) ?? null;
  for (const item of sources.values()) {
    const doc = item.doc!;
    for (const row of item.rows) {
      stopped();
      const rowId = ids.get(notionId(row.id))!;
      const values: Record<string, unknown> = {};
      const rich: Record<string, RichSpan[]> = {};
      const properties = readDatabase(doc).properties;
      for (const value of Object.values(row.properties ?? {})) {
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
          setPropertyConfig(doc, property.id, {
            ...property.config,
            options: [...(property.config.options ?? []), ...cell.newOptions],
          });
          property.config = {
            ...property.config,
            options: [...(property.config.options ?? []), ...cell.newOptions],
          };
        }
        values[mapped.id] = cell.value;
        if (cell.rich) rich[mapped.id] = cell.rich;
      }
      const createdBy = (row as unknown as { created_by?: { id: string } }).created_by?.id;
      addRow(doc, {
        actor: createdBy ? userOf(createdBy) : null,
        id: rowId,
        title: titleOf(row),
        values,
        rich,
        ...(row.created_time ? { now: Date.parse(row.created_time) } : {}),
      });
      rows++;
      const icon = await iconOf(row.icon);
      const cover = await coverOf(row.cover);
      if (icon || cover)
        setRowPageFields(
          doc,
          rowId,
          { ...(icon ? { icon } : {}), ...(cover ? { cover } : {}) },
          null,
        );
      const tree = await treeOf(row.id);
      for (const child of childrenIn(tree)) {
        if (child.type !== 'child_database' || sourcesOfDatabase.has(child.id)) continue;
        const db = await databaseOf(child.id);
        const source = db?.data_sources?.map((s) => notionId(s.id)).find((s) => sources.has(s));
        if (source) linkedViews.set(child.id, source);
      }
      write(rowId, await blocks(tree, contextFor(titleOf(row) || item.title)));
      done++;
      progress();
    }
  }

  // The import's page lists what came across at the top.
  write(
    rootId,
    top.map((pageId) => ({ type: 'pageLink', attrs: { pageId } })),
  );
  return { rootId, pages, databases, rows, files, warnings: [...warnings] };
}
