import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { Forest, type Tree, type TreeInfo } from './forest';
import {
  canEditTags,
  createTag,
  deleteTag,
  listTags,
  observeTags,
  setPageTags,
  tagNameProblem,
  togglePageTag,
  updateTag,
} from './tags';
import { createPage, getPage, readPageTags } from './workspace';

const tree = (id: string, kind: TreeInfo['kind'], role: TreeInfo['role'] = 'full'): Tree => ({
  info: { id, scope: id, kind, name: id, role, parent: null },
  doc: new Y.Doc(),
});

describe('page tags', () => {
  it('makes, renames, recolors and deletes tags, listed by name', () => {
    const doc = new Y.Doc();
    const research = createTag(doc, ' Research ', 'blue', 1);
    const arm = createTag(doc, 'arm', 'green', 2);
    expect(listTags(doc).map((t) => [t.name, t.color])).toEqual([
      ['arm', 'green'],
      ['Research', 'blue'],
    ]);

    expect(tagNameProblem(doc, 'research')).toMatch(/already/);
    expect(tagNameProblem(doc, '  ')).toMatch(/name/);
    expect(tagNameProblem(doc, 'x'.repeat(33))).toMatch(/32/);
    expect(tagNameProblem(doc, 'Research', research)).toBeNull();
    expect(() => createTag(doc, 'RESEARCH')).toThrow(/already/);

    updateTag(doc, arm, { name: 'Robot arm', color: 'purple' });
    expect(listTags(doc).find((t) => t.id === arm)).toMatchObject({
      name: 'Robot arm',
      color: 'purple',
      at: 2,
    });
    expect(() => updateTag(doc, arm, { name: 'research' })).toThrow(/already/);

    deleteTag(doc, research);
    expect(listTags(doc).map((t) => t.name)).toEqual(['Robot arm']);
  });

  it('tags pages, and drops ids that are not tags', () => {
    const doc = new Y.Doc();
    const research = createTag(doc, 'Research');
    const ideas = createTag(doc, 'Ideas');
    const page = createPage(doc, { title: 'Gripper notes' });
    expect(getPage(doc, page)?.tags).toBeUndefined();

    setPageTags(doc, page, [research, 'not-a-tag', research], 10);
    expect(getPage(doc, page)).toMatchObject({ tags: [research], updatedAt: 10 });
    togglePageTag(doc, page, ideas, [research]);
    expect(getPage(doc, page)?.tags).toEqual([research, ideas]);
    togglePageTag(doc, page, research, [research, ideas]);
    expect(getPage(doc, page)?.tags).toEqual([ideas]);
    setPageTags(doc, page, []);
    expect(getPage(doc, page)?.tags).toBeUndefined();

    // A deleted tag stays on the page until it's next tagged; readers skip it.
    setPageTags(doc, page, [ideas]);
    deleteTag(doc, ideas);
    expect(getPage(doc, page)?.tags).toEqual([ideas]);
    expect(listTags(doc)).toEqual([expect.objectContaining({ name: 'Research' })]);
    setPageTags(doc, page, [ideas, research]);
    expect(getPage(doc, page)?.tags).toEqual([research]);
  });

  it('reads stored tags defensively', () => {
    expect(readPageTags(undefined)).toEqual([]);
    expect(readPageTags('x')).toEqual([]);
    expect(readPageTags(['a', 3, '', 'a', 'b'])).toEqual(['a', 'b']);
  });

  it('keeps tags in the workspace doc of a forest, and pages’ tags in their own tree', () => {
    const workspace = tree('workspace', 'teamspace', 'edit');
    const mine = tree('tree:mine', 'private');
    const forest = new Forest([workspace, mine]);
    const changes: number[] = [];
    const stop = observeTags(forest, () => changes.push(1));
    const tag = createTag(forest, 'Research');
    stop();
    expect(changes).toHaveLength(1);
    expect(workspace.doc.getMap('pageTags').has(tag)).toBe(true);

    const page = createPage(forest, { title: 'Diary' });
    setPageTags(forest, page, [tag]);
    expect(getPage(forest, page)?.tags).toEqual([tag]);
    expect(mine.doc.getMap<Y.Map<unknown>>('pages').get(page)?.get('tags')).toEqual([tag]);
    expect(canEditTags(forest)).toBe(true);
  });

  it('lets only people who may edit the workspace doc change tags', () => {
    expect(canEditTags(new Y.Doc())).toBe(true);
    expect(canEditTags(new Forest([tree('workspace', 'teamspace', 'view')]))).toBe(false);
    // A guest has no workspace doc at all.
    expect(canEditTags(new Forest([tree('tree:mine', 'private')]))).toBe(false);
  });
});
