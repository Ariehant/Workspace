import { createPage, createTag, getPage, isInTrash } from '@workspace/core';
import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { moveAll, rangeBetween, tagAll, topmost, trashAll } from './bulk';

function tree() {
  const doc = new Y.Doc();
  const a = createPage(doc, { title: 'A' });
  const a1 = createPage(doc, { title: 'A1', parentId: a });
  const a11 = createPage(doc, { title: 'A11', parentId: a1 });
  const b = createPage(doc, { title: 'B' });
  const c = createPage(doc, { title: 'C' });
  return { doc, a, a1, a11, b, c };
}

describe('several pages at once', () => {
  it('acts on the topmost picked pages (those inside go along)', () => {
    const { doc, a, a1, a11, b } = tree();
    expect(topmost(doc, [a11, a, b, a1]).sort()).toEqual([a, b].sort());
    expect(topmost(doc, [a11, b])).toEqual([a11, b]);
  });

  it('picks a range in the order shown', () => {
    expect(rangeBetween(['a', 'b', 'c', 'd'], 'c', 'a')).toEqual(['a', 'b', 'c']);
    expect(rangeBetween(['a', 'b'], 'x', 'b')).toEqual(['b']);
  });

  it('moves, tags and trashes them together', () => {
    const { doc, a, a1, a11, b, c } = tree();
    // Into one of them: that one stays where it is.
    expect(moveAll(doc, [a1, b, c], { parentId: c })).toEqual([a1, b]);
    expect(getPage(doc, a1)?.parentId).toBe(c);
    expect(getPage(doc, b)?.parentId).toBe(c);
    expect(getPage(doc, a11)?.parentId).toBe(a1);

    const tag = createTag(doc, 'Urgent');
    tagAll(doc, [a, b], tag);
    tagAll(doc, [a], tag);
    expect(getPage(doc, a)?.tags).toEqual([tag]);
    expect(getPage(doc, b)?.tags).toEqual([tag]);

    trashAll(doc, [a, c, a11]);
    expect(isInTrash(doc, a)).toBe(true);
    expect(isInTrash(doc, c)).toBe(true);
    expect(isInTrash(doc, a11)).toBe(true);
  });
});
