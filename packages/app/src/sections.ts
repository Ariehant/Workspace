import { roleAllows, type Forest, type PageTreeNode, type TreeKind } from '@workspace/core';

/** A part of the sidebar: a teamspace, the pages shared with you, your private pages. */
export interface SidebarSection {
  /**
   * The tree doc it shows (or `shared`, for pages shared with you from elsewhere; `tag:<id>`,
   * for the pages with a tag).
   */
  id: string;
  kind: TreeKind | 'tag';
  title: string;
  nodes: PageTreeNode[];
  /** The tree new top-level pages go to from here; `null` if they can't. */
  addTo: string | null;
  /** A teamspace's scope (its menu: settings, leaving). */
  scope: string | null;
}

/**
 * The sidebar's sections, in Notion's order: teamspaces (by name), Shared, Private. A
 * workspace that isn't on a server has one, "Pages", as before.
 */
export function buildSections(forest: Forest, tree: PageTreeNode[]): SidebarSection[] {
  const trees = forest.list();
  const local = trees.find((t) => t.info.kind === 'local');
  if (local) {
    return [
      {
        id: local.info.id,
        kind: 'local',
        title: 'Pages',
        nodes: tree,
        addTo: local.info.id,
        scope: null,
      },
    ];
  }
  const byHome = new Map<string, PageTreeNode[]>();
  for (const node of tree) {
    const home = node.page.home ?? '';
    let list = byHome.get(home);
    if (!list) byHome.set(home, (list = []));
    list.push(node);
  }
  const editable = (role: Parameters<typeof roleAllows>[0]) => roleAllows(role, 'edit');
  const teamspaces = trees
    .filter((t) => t.info.kind === 'teamspace')
    .sort((a, b) => a.info.name.localeCompare(b.info.name))
    .map((t): SidebarSection => ({
      id: t.info.id,
      kind: 'teamspace',
      title: t.info.name || 'Teamspace',
      nodes: byHome.get(t.info.id) ?? [],
      addTo: editable(t.info.role) ? t.info.id : null,
      scope: t.info.scope,
    }));
  // Pages shared with you whose place you can't see (else they show in that place).
  const shared = trees
    .filter((t) => t.info.kind === 'shared')
    .flatMap((t) => byHome.get(t.info.id) ?? []);
  const own = trees.filter((t) => t.info.kind === 'private');
  return [
    ...teamspaces,
    ...(shared.length > 0
      ? [
          {
            id: 'shared',
            kind: 'shared' as const,
            title: 'Shared',
            nodes: shared,
            addTo: null,
            scope: null,
          },
        ]
      : []),
    ...own.map((t): SidebarSection => ({
      id: t.info.id,
      kind: 'private',
      title: 'Private',
      nodes: byHome.get(t.info.id) ?? [],
      addTo: editable(t.info.role) ? t.info.id : null,
      scope: null,
    })),
  ];
}

/** What the sidebar shows: every section, one kind of them, or the pages with a tag. */
export type SidebarFilter = 'all' | 'private' | 'shared' | `tag:${string}`;

/** A stored filter, or `all` when it isn't one (or its tag is gone). */
export function parseSidebarFilter(value: unknown, tagIds: readonly string[]): SidebarFilter {
  if (value === 'private' || value === 'shared') return value;
  if (typeof value === 'string' && value.startsWith('tag:') && tagIds.includes(value.slice(4))) {
    return value as SidebarFilter;
  }
  return 'all';
}

/**
 * The sections the sidebar shows with `filter`: all of them; only Private, or only Shared; or
 * one section of the pages with a tag, from every section, at any depth (each with its own
 * pages inside; one under another that has the tag isn't repeated).
 */
export function filterSections(
  sections: SidebarSection[],
  filter: SidebarFilter,
  tagName?: string,
): SidebarSection[] {
  if (filter === 'all') return sections;
  if (filter === 'private' || filter === 'shared') {
    return sections.filter((s) => s.kind === filter);
  }
  const tag = filter.slice(4);
  const nodes: PageTreeNode[] = [];
  const visit = (list: PageTreeNode[]) => {
    for (const node of list) {
      if (node.page.tags?.includes(tag)) nodes.push(node);
      else visit(node.children);
    }
  };
  for (const section of sections) visit(section.nodes);
  return [{ id: filter, kind: 'tag', title: tagName ?? 'Tag', nodes, addTo: null, scope: null }];
}
