import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  WORKSPACE_DOC_ID,
  createPage,
  deletePagePermanently,
  getPage,
  getPageContent,
  setPageTitle,
  trashPage,
} from '@workspace/core';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { DocManager, MAIN_ORIGIN, SqliteStore } from './index';

let dir: string;
let dbPath: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'ws-store-'));
  dbPath = join(dir, 'workspace.db');
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

/** Simulates a renderer window: edits a local doc and ships updates to the manager. */
function connectWindow(manager: DocManager, docId: string, name: string) {
  const doc = new Y.Doc();
  Y.applyUpdate(doc, manager.open(docId), 'load');
  doc.on('update', (update: Uint8Array, origin: unknown) => {
    if (origin !== 'remote' && origin !== 'load') manager.applyUpdate(docId, update, name);
  });
  manager.onUpdate((id, update, origin) => {
    if (id === docId && origin !== name) Y.applyUpdate(doc, update, 'remote');
  });
  return doc;
}

function writeParagraph(doc: Y.Doc, text: string) {
  const p = new Y.XmlElement('paragraph');
  p.insert(0, [new Y.XmlText(text)]);
  getPageContent(doc).push([p]);
}

describe('SqliteStore', () => {
  it('migrates once and keeps settings', () => {
    const store = new SqliteStore(dbPath);
    store.setSetting('theme', 'dark');
    store.setSetting('lastPage', { id: 'p1' });
    store.close();

    const reopened = new SqliteStore(dbPath);
    expect(reopened.getSetting('theme')).toBe('dark');
    expect(reopened.getSetting('lastPage')).toEqual({ id: 'p1' });
    expect(reopened.getSetting('missing')).toBeUndefined();
    reopened.close();
  });

  it('stores and compacts update logs', () => {
    const store = new SqliteStore(dbPath);
    store.appendUpdate('d', new Uint8Array([1, 2]));
    store.appendUpdate('d', new Uint8Array([3]));
    expect(store.getUpdates('d')).toEqual([new Uint8Array([1, 2]), new Uint8Array([3])]);
    store.replaceUpdates('d', new Uint8Array([9]));
    expect(store.getUpdates('d')).toEqual([new Uint8Array([9])]);
    store.deleteDoc('d');
    expect(store.getUpdates('d')).toEqual([]);
    store.close();
  });
});

describe('DocManager', () => {
  it('persists pages and content across restarts', () => {
    let store = new SqliteStore(dbPath);
    let manager = new DocManager(store);
    const ws = connectWindow(manager, WORKSPACE_DOC_ID, 'w1');
    const pageId = createPage(ws, { title: 'Roadmap' });
    const page = connectWindow(manager, pageId, 'w1');
    writeParagraph(page, 'Ship phase zero');
    manager.close();
    store.close();

    store = new SqliteStore(dbPath);
    manager = new DocManager(store);
    expect(getPage(manager.workspace, pageId)?.title).toBe('Roadmap');
    const reloaded = new Y.Doc();
    Y.applyUpdate(reloaded, manager.open(pageId));
    expect(getPageContent(reloaded).toString()).toBe('<paragraph>Ship phase zero</paragraph>');
    manager.close();
    store.close();
  });

  it('compacts long update logs on load', () => {
    const store = new SqliteStore(dbPath);
    let manager = new DocManager(store, { compactThreshold: 5 });
    const ws = connectWindow(manager, WORKSPACE_DOC_ID, 'w1');
    const id = createPage(ws, { title: '' });
    for (let i = 0; i < 20; i++) setPageTitle(ws, id, `Title ${i}`);
    manager.close();
    expect(store.getUpdates(WORKSPACE_DOC_ID).length).toBeGreaterThan(5);

    manager = new DocManager(store, { compactThreshold: 5 });
    expect(store.getUpdates(WORKSPACE_DOC_ID)).toHaveLength(1);
    expect(getPage(manager.workspace, id)?.title).toBe('Title 19');
    manager.close();
    store.close();
  });

  it("opens docs for windows from what's stored, loading them only when they change", () => {
    const store = new SqliteStore(dbPath);
    const manager = new DocManager(store);
    const ws = connectWindow(manager, WORKSPACE_DOC_ID, 'w1');
    const pageId = createPage(ws, { title: 'Notes' });
    const page = connectWindow(manager, pageId, 'w1');
    writeParagraph(page, 'stored');
    manager.release(pageId);
    expect(manager.loaded(pageId)).toBeNull();

    // A window opens it: the stored updates, without loading it here.
    const opened = new Y.Doc();
    opened.transact(() => {
      for (const update of manager.openUpdates(pageId)) Y.applyUpdate(opened, update);
    });
    expect(getPageContent(opened).toString()).toContain('stored');
    expect(manager.loaded(pageId)).toBeNull();

    // It edits it: loaded now, and held until the window lets go.
    const sv = Y.encodeStateVector(opened);
    writeParagraph(opened, 'edited');
    manager.applyUpdate(pageId, Y.encodeStateAsUpdate(opened, sv), 'w2');
    expect(manager.loaded(pageId)).not.toBeNull();
    manager.flush();
    expect(manager.loaded(pageId)).not.toBeNull();
    manager.release(pageId);
    expect(manager.loaded(pageId)).toBeNull();
    expect(store.search('edited').map((r) => r.id)).toEqual([pageId]);
    manager.close();
    store.close();
  });

  it('relays edits between windows', () => {
    const store = new SqliteStore(dbPath);
    const manager = new DocManager(store);
    const w1 = connectWindow(manager, WORKSPACE_DOC_ID, 'w1');
    const w2 = connectWindow(manager, WORKSPACE_DOC_ID, 'w2');
    const id = createPage(w1, { title: 'Shared' });
    expect(getPage(w2, id)?.title).toBe('Shared');
    manager.close();
    store.close();
  });

  it('indexes titles and content for search, hiding trashed pages', () => {
    const store = new SqliteStore(dbPath);
    const manager = new DocManager(store);
    const ws = connectWindow(manager, WORKSPACE_DOC_ID, 'w1');
    const a = createPage(ws, { title: 'Robot arm calibration' });
    const b = createPage(ws, { title: 'Grocery list' });
    const page = connectWindow(manager, b, 'w1');
    writeParagraph(page, 'Buy servo motors and café crème');
    manager.flush();

    expect(store.search('calib').map((r) => r.id)).toEqual([a]);
    expect(store.search('servo').map((r) => r.id)).toEqual([b]);
    expect(store.search('cafe creme')[0]?.snippet).toContain('[café]');
    expect(store.search('!!!')).toEqual([]);

    trashPage(ws, b);
    manager.flush();
    expect(store.search('servo')).toEqual([]);
    expect(store.getPageIndex(b)?.inTrash).toBe(true);
    manager.close();
    store.close();
  });

  it("searches with quick find's filters and sorts, and lists pages with an empty query", () => {
    const store = new SqliteStore(dbPath);
    const page = (id: string, title: string, extra: Record<string, unknown>) => ({
      id,
      parentId: null,
      title,
      icon: null,
      sortKey: id,
      inTrash: false,
      createdAt: 100,
      updatedAt: 100,
      ...extra,
    });
    const pages = [
      page('a', 'Arm spec', { treeId: 't1', createdBy: 'ada', createdAt: 10, updatedAt: 500 }),
      page('b', 'Notes', { treeId: 't2', createdBy: 'bob', createdAt: 30, updatedAt: 300 }),
      page('c', 'Old spec', { treeId: 't2', createdAt: 20, updatedAt: 50 }),
      page('db', 'Parts', { treeId: 't1', createdBy: 'ada' }),
    ];
    store.syncPageIndex(pages);
    store.setPageBody('b', 'the spec of the gripper');
    store.syncRowIndex('db', [
      {
        id: 'r1',
        title: 'Spec sheet',
        icon: null,
        sortKey: 'a',
        inTrash: false,
        createdAt: 40,
        updatedAt: 400,
        createdBy: 'bob',
        props: '',
      },
    ]);
    const ids = (q: string, o = {}) => store.search(q, o).map((r) => r.id);

    expect(ids('spec').sort()).toEqual(['a', 'b', 'c', 'r1']);
    // Titles only: not "b", whose content says it.
    expect(ids('spec', { titlesOnly: true }).sort()).toEqual(['a', 'c', 'r1']);
    // A tree: a row is in its database's.
    expect(ids('spec', { trees: ['t1'] }).sort()).toEqual(['a', 'r1']);
    expect(ids('spec', { editedAfter: 350 }).sort()).toEqual(['a', 'r1']);
    expect(ids('spec', { createdBy: 'bob' }).sort()).toEqual(['b', 'r1']);
    expect(ids('spec', { sort: 'edited' })).toEqual(['a', 'r1', 'b', 'c']);
    expect(ids('spec', { sort: 'created' })).toEqual(['r1', 'b', 'c', 'a']);
    expect(ids('spec', { limit: 2, sort: 'edited' })).toEqual(['a', 'r1']);
    // An empty query lists what the filters let through; with none, nothing.
    expect(ids('', { trees: ['t2'], sort: 'edited' })).toEqual(['b', 'c']);
    expect(ids('')).toEqual([]);
    const hit = store.search('arm')[0]!;
    expect([hit.createdAt, hit.updatedAt]).toEqual([10, 500]);

    // In a page: it, its sub-pages all the way down, and the rows of databases in it.
    store.syncPageIndex([
      ...pages.map((p) => (p.id === 'db' ? { ...p, parentId: 'e' } : p)),
      page('d', 'Spec draft', { treeId: 't1', parentId: 'a' }),
      page('e', 'Deeper', { treeId: 't1', parentId: 'd' }),
    ]);
    expect(ids('spec', { under: 'a' }).sort()).toEqual(['a', 'd', 'r1']);
    expect(ids('spec', { under: 'e' }).sort()).toEqual(['r1']);
    expect(ids('spec', { under: 'b' })).toEqual(['b']);
    expect(ids('', { under: 'd', sort: 'edited' }).sort()).toEqual(['d', 'db', 'e', 'r1']);
    store.close();
  });

  it('stamps updatedAt when page content changes, without echoing to the editor', () => {
    const store = new SqliteStore(dbPath);
    const manager = new DocManager(store);
    const ws = connectWindow(manager, WORKSPACE_DOC_ID, 'w1');
    const id = createPage(ws, { title: 'Log', now: 1 });
    const page = connectWindow(manager, id, 'w1');
    const origins: unknown[] = [];
    manager.onUpdate((docId, _u, origin) => docId === WORKSPACE_DOC_ID && origins.push(origin));

    writeParagraph(page, 'entry');
    manager.flush();
    expect(getPage(ws, id)!.updatedAt).toBeGreaterThan(1);
    expect(origins).toEqual([MAIN_ORIGIN]);
    manager.close();
    store.close();
  });

  it('drops page docs when pages are deleted permanently', () => {
    const store = new SqliteStore(dbPath);
    const manager = new DocManager(store);
    const ws = connectWindow(manager, WORKSPACE_DOC_ID, 'w1');
    const id = createPage(ws, { title: 'Temp' });
    writeParagraph(connectWindow(manager, id, 'w1'), 'scratch');
    manager.flush();
    expect(store.getUpdates(id).length).toBeGreaterThan(0);

    deletePagePermanently(ws, id);
    manager.flush();
    expect(store.getUpdates(id)).toEqual([]);
    expect(store.getPageIndex(id)).toBeNull();
    manager.close();
    store.close();
  });
});
