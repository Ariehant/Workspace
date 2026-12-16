import {
  Forest,
  buildPageTree,
  createPage,
  createTag,
  listPages,
  localTree,
  moveSubtree,
  setPageTags,
  type Tree,
  type TreeInfo,
} from '@workspace/core';
import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { buildSections, filterSections, parseSidebarFilter } from './sections';

const tree = (id: string, kind: TreeInfo['kind'], role: TreeInfo['role'], name = id): Tree => ({
  info: { id: `tree:${id}`, scope: id, kind, name, role, parent: null },
  doc: new Y.Doc(),
});
const sectionsOf = (forest: Forest) =>
  buildSections(forest, buildPageTree(listPages(forest))).map((s) => ({
    title: s.title,
    pages: s.nodes.map((n) => n.page.title),
    addTo: s.addTo,
  }));

describe('sidebar sections', () => {
  it('a workspace that isn’t on a server: one section, as before', () => {
    const forest = new Forest([localTree(new Y.Doc())]);
    createPage(forest, { title: 'Notes' });
    expect(sectionsOf(forest)).toEqual([{ title: 'Pages', pages: ['Notes'], addTo: 'workspace' }]);
  });

  it('teamspaces by name, then pages shared with you, then your private pages', () => {
    const ops = tree('ops', 'teamspace', 'view', 'Operations');
    const eng = tree('eng', 'teamspace', 'edit', 'Engineering');
    const mine = tree('mine', 'private', 'full');
    const shared = tree('spec', 'shared', 'comment');
    const elsewhere = new Y.Doc();
    const forest = new Forest([ops, eng, mine, shared]);
    createPage(forest, { title: 'Runbook', tree: ops.info.id });
    createPage(forest, { title: 'Gear plan', tree: eng.info.id });
    createPage(forest, { title: 'Diary' });
    // A page shared from somewhere this person can't see: under "Shared".
    const spec = createPage(elsewhere, { title: 'Spec' });
    moveSubtree(elsewhere, shared.doc, spec, { stubScope: 'spec' });

    expect(sectionsOf(forest)).toEqual([
      { title: 'Engineering', pages: ['Gear plan'], addTo: 'tree:eng' },
      { title: 'Operations', pages: ['Runbook'], addTo: null },
      { title: 'Shared', pages: ['Spec'], addTo: null },
      { title: 'Private', pages: ['Diary'], addTo: 'tree:mine' },
    ]);
  });

  it('filters to Private, to Shared, or to the pages with a tag from every section', () => {
    const workspace: Tree = {
      info: {
        id: 'workspace',
        scope: 'workspace',
        kind: 'teamspace',
        name: 'Lab',
        role: 'edit',
        parent: null,
      },
      doc: new Y.Doc(),
    };
    const mine = tree('mine', 'private', 'full');
    const forest = new Forest([workspace, mine]);
    const research = createTag(forest, 'Research');
    const plan = createPage(forest, { title: 'Plan', tree: 'workspace' });
    const notes = createPage(forest, { title: 'Notes', tree: 'workspace', parentId: plan });
    const deeper = createPage(forest, { title: 'Deeper', tree: 'workspace', parentId: notes });
    const diary = createPage(forest, { title: 'Diary' });
    setPageTags(forest, notes, [research]);
    setPageTags(forest, deeper, [research]);
    setPageTags(forest, diary, [research]);
    const sections = buildSections(forest, buildPageTree(listPages(forest)));
    const view = (filter: Parameters<typeof filterSections>[1]) =>
      filterSections(sections, filter, 'Research').map((s) => ({
        kind: s.kind,
        title: s.title,
        pages: s.nodes.map((n) => n.page.title),
        addTo: s.addTo,
      }));

    expect(view('all').map((s) => s.title)).toEqual(['Lab', 'Private']);
    expect(view('private')).toEqual([
      { kind: 'private', title: 'Private', pages: ['Diary'], addTo: 'tree:mine' },
    ]);
    expect(view('shared')).toEqual([]);
    // Notes (with Deeper inside it, not repeated) and Diary.
    expect(view(`tag:${research}`)).toEqual([
      { kind: 'tag', title: 'Research', pages: ['Notes', 'Diary'], addTo: null },
    ]);
  });

  it('reads a stored filter, and falls back to all pages', () => {
    expect(parseSidebarFilter('private', [])).toBe('private');
    expect(parseSidebarFilter('shared', [])).toBe('shared');
    expect(parseSidebarFilter('tag:a', ['a'])).toBe('tag:a');
    expect(parseSidebarFilter('tag:gone', ['a'])).toBe('all');
    expect(parseSidebarFilter(undefined, [])).toBe('all');
    expect(parseSidebarFilter(42, [])).toBe('all');
  });
});
