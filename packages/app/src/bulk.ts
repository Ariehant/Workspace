/**
 * Several pages at once (the sidebar's multi-select, the trash's): which to act on, and the
 * actions, each over the page tree's own functions.
 */
import {
  getPage,
  movePage,
  setPageTags,
  trashPage,
  type DocClient,
  type MovePageTarget,
  type PageId,
  type PageTree,
} from '@workspace/core';
import { duplicatePage } from './page-actions';

/** The picked pages without those inside another picked one (they go along with it). */
export function topmost(tree: PageTree, ids: Iterable<PageId>): PageId[] {
  const set = new Set(ids);
  return [...set].filter((id) => {
    let parent = getPage(tree, id)?.parentId ?? null;
    const seen = new Set<PageId>();
    while (parent && !seen.has(parent)) {
      if (set.has(parent)) return false;
      seen.add(parent);
      parent = getPage(tree, parent)?.parentId ?? null;
    }
    return true;
  });
}

/** Shift+click: the pages shown between the last picked one and this one (both included). */
export function rangeBetween(order: readonly PageId[], from: PageId, to: PageId): PageId[] {
  const a = order.indexOf(from);
  const b = order.indexOf(to);
  if (a < 0 || b < 0) return [to];
  return order.slice(Math.min(a, b), Math.max(a, b) + 1);
}

/** Move pages under one parent (or the top level); `move` handles each (another scope…). */
export function moveAll(
  tree: PageTree,
  ids: Iterable<PageId>,
  target: MovePageTarget,
  move: (id: PageId, target: MovePageTarget) => void = (id, t) => movePage(tree, id, t),
): PageId[] {
  const moved: PageId[] = [];
  for (const id of topmost(tree, ids)) {
    if (target.parentId === id) continue;
    move(id, target);
    moved.push(id);
  }
  return moved;
}

export function trashAll(tree: PageTree, ids: Iterable<PageId>): void {
  for (const id of topmost(tree, ids)) trashPage(tree, id);
}

/** Put a tag on each page that hasn't got it. */
export function tagAll(tree: PageTree, ids: Iterable<PageId>, tagId: string): void {
  for (const id of new Set(ids)) {
    const tags = getPage(tree, id)?.tags ?? [];
    if (!tags.includes(tagId)) setPageTags(tree, id, [...tags, tagId]);
  }
}

/** Copies of each, one after another (each copy's content is read and written in turn). */
export async function duplicateAll(
  client: DocClient,
  tree: PageTree,
  ids: Iterable<PageId>,
  userId: string,
): Promise<PageId[]> {
  const copies: PageId[] = [];
  for (const id of topmost(tree, ids)) copies.push(await duplicatePage(client, tree, id, userId));
  return copies;
}
