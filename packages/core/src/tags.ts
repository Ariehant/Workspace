import type * as Y from 'yjs';
import { Forest, roleAllows } from './forest';
import { PAGES_MAP, PageField, type PageId } from './schema';
import { newId } from './ids';
import { readPageTags, workspaceDataDoc, type PageTree } from './workspace';

/**
 * Page tags: labels the workspace shares (Research, Robotics…), put on pages from the sidebar,
 * and a filter for the sidebar. The tags themselves are kept in the workspace's data doc (see
 * `workspaceDataDoc`), so everyone in the workspace has the same ones, offline too; each page
 * keeps the ids of its tags in its own metadata (`PageMeta.tags`).
 */
const TAGS = 'pageTags';

export const TAG_COLORS = [
  'gray',
  'brown',
  'orange',
  'yellow',
  'green',
  'blue',
  'purple',
  'pink',
  'red',
] as const;
export type TagColor = (typeof TAG_COLORS)[number];

export interface PageTag {
  id: string;
  name: string;
  color: TagColor;
  /** When it was made (tags are listed by name). */
  at: number;
}

export const TAG_NAME_MAX = 32;

const tagMap = (doc: Y.Doc) => doc.getMap<unknown>(TAGS);

function read(id: string, value: unknown): PageTag | null {
  if (!value || typeof value !== 'object') return null;
  const v = value as Partial<PageTag>;
  if (typeof v.name !== 'string' || !v.name.trim()) return null;
  return {
    id,
    name: v.name,
    color: TAG_COLORS.includes(v.color as TagColor) ? (v.color as TagColor) : 'gray',
    at: typeof v.at === 'number' ? v.at : 0,
  };
}

/** Every tag of the workspace, by name. */
export function listTags(tree: PageTree): PageTag[] {
  return [...tagMap(workspaceDataDoc(tree)).entries()]
    .flatMap(([id, value]) => {
      const tag = read(id, value);
      return tag ? [tag] : [];
    })
    .sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }));
}

/** Why a name can't be a tag's (`except`: the tag being renamed), or null when it can. */
export function tagNameProblem(tree: PageTree, name: string, except?: string): string | null {
  const clean = name.trim();
  if (!clean) return 'Give the tag a name';
  if (clean.length > TAG_NAME_MAX) return `Up to ${TAG_NAME_MAX} characters`;
  const lower = clean.toLocaleLowerCase();
  const taken = listTags(tree).some((t) => t.id !== except && t.name.toLocaleLowerCase() === lower);
  return taken ? `There's a tag called ${clean} already` : null;
}

/** Make a tag; returns its id. Throws when the name can't be used. */
export function createTag(
  tree: PageTree,
  name: string,
  color: TagColor = 'gray',
  now = Date.now(),
): string {
  const problem = tagNameProblem(tree, name);
  if (problem) throw new Error(problem);
  const id = newId();
  tagMap(workspaceDataDoc(tree)).set(id, { name: name.trim(), color, at: now });
  return id;
}

/** Rename a tag or change its color. Throws when the new name can't be used. */
export function updateTag(
  tree: PageTree,
  id: string,
  change: { name?: string; color?: TagColor },
): void {
  const map = tagMap(workspaceDataDoc(tree));
  const tag = read(id, map.get(id));
  if (!tag) throw new Error('No such tag');
  if (change.name !== undefined) {
    const problem = tagNameProblem(tree, change.name, id);
    if (problem) throw new Error(problem);
  }
  map.set(id, {
    name: change.name?.trim() ?? tag.name,
    color: change.color ?? tag.color,
    at: tag.at,
  });
}

/**
 * Delete a tag. Pages keep its id until they're next tagged (`setPageTags` drops ids that
 * aren't tags any more); readers skip it, so it's gone everywhere at once.
 */
export function deleteTag(tree: PageTree, id: string): void {
  tagMap(workspaceDataDoc(tree)).delete(id);
}

/** Call `listener` whenever the workspace's tags change. */
export function observeTags(tree: PageTree, listener: () => void): () => void {
  const map = tagMap(workspaceDataDoc(tree));
  const onChange = () => listener();
  map.observe(onChange);
  return () => map.unobserve(onChange);
}

/**
 * Whether this person may make, rename and delete tags: anyone who may edit the workspace doc
 * (members and up on a server; everyone on a desktop of their own). Guests may not.
 */
export function canEditTags(tree: PageTree): boolean {
  if (!(tree instanceof Forest)) return true;
  const own = tree.get('workspace');
  return !!own && roleAllows(own.info.role, 'edit');
}

/** Set the tags of a page (the ids of the workspace's tags; others are dropped). */
export function setPageTags(
  tree: PageTree,
  pageId: PageId,
  tagIds: string[],
  now = Date.now(),
): void {
  const known = new Set(listTags(tree).map((t) => t.id));
  const tags = readPageTags(tagIds).filter((id) => known.has(id));
  const doc = tree instanceof Forest ? tree.entryOf(pageId)?.tree.doc : tree;
  const page =
    tree instanceof Forest
      ? tree.entryOf(pageId)?.map
      : tree.getMap<Y.Map<unknown>>(PAGES_MAP).get(pageId);
  if (!doc || !page) throw new Error(`Page not found: ${pageId}`);
  doc.transact(() => {
    if (tags.length > 0) page.set(PageField.tags, tags);
    else page.delete(PageField.tags);
    page.set(PageField.updatedAt, now);
  });
}

/** Put a tag on a page, or take it off. */
export function togglePageTag(
  tree: PageTree,
  pageId: PageId,
  tagId: string,
  current: string[],
  now = Date.now(),
): void {
  const next = current.includes(tagId) ? current.filter((t) => t !== tagId) : [...current, tagId];
  setPageTags(tree, pageId, next, now);
}
