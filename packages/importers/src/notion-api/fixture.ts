/**
 * A small Notion workspace, as Notion's API returns it: the owner's study Dashboard (two
 * columns with a button and links, a gallery that's a view of Courses, a sub-page), and the
 * Courses and Exams databases with selects, status groups, a formula, a relation both ways,
 * a rollup and a button property. For the unit tests and the desktop's E2E fake of Notion.
 */
import { notionId } from './types';

/** Where the fixture's files are (a path on the fake's own origin). */
const FILES = '{{base}}/files';

/** A Notion id from a short number. */
export const nid = (n: number) => notionId(n.toString(16).padStart(32, '0'));
export const text = (content: string, extra: Record<string, unknown> = {}) => ({
  type: 'text',
  plain_text: content,
  text: { content },
  annotations: {},
  ...extra,
});
const title = (content: string) => ({ id: 'title', type: 'title', title: [text(content)] });

export const DASHBOARD = nid(1);
export const NOTES = nid(2);
export const COURSES_DB = nid(10);
export const COURSES = nid(11);
export const EXAMS_DB = nid(20);
export const EXAMS = nid(21);
export const LINKED = nid(30);
export const ROBOTICS = nid(100);
export const VISION = nid(101);
export const MIDTERM = nid(200);
export const ALICE = nid(900);
export const TEMPLATE = nid(300);
const SYNCED = nid(2002);
const EMOJI = nid(700);

export const block = (
  id: string,
  type: string,
  data: Record<string, unknown> = {},
  children?: unknown[],
) => ({
  object: 'block',
  id,
  type,
  has_children: !!children,
  [type]: data,
  ...(children ? { _children: children } : {}),
});

/** The owner's Dashboard, in small: two columns, a button, a linked gallery, a sub-page. */
const dashboardBlocks = [
  block(nid(1001), 'column_list', {}, [
    block(nid(1002), 'column', {}, [
      block(nid(1003), 'heading_2', { rich_text: [text('Quick Adds')] }),
      block(nid(1004), 'unsupported', { block_type: 'button' }),
    ]),
    block(nid(1005), 'column', {}, [
      block(nid(1006), 'heading_2', { rich_text: [text('Navigation')] }),
      block(nid(1007), 'link_to_page', { type: 'database_id', database_id: COURSES_DB }),
    ]),
  ]),
  block(LINKED, 'child_database', { title: 'Current Courses' }),
  block(NOTES, 'child_page', { title: 'Notes' }),
];

export const sources: Record<string, unknown> = {
  [COURSES]: {
    object: 'data_source',
    id: COURSES,
    parent: { type: 'database_id', database_id: COURSES_DB },
    title: [text('Courses')],
    properties: {
      Name: { id: 'title', name: 'Name', type: 'title', title: {} },
      Year: {
        id: 'yr',
        name: 'Year',
        type: 'select',
        select: { options: [{ id: 'y1', name: '1st', color: 'blue' }] },
      },
      Status: {
        id: 'st',
        name: 'Status',
        type: 'status',
        status: {
          options: [
            { id: 's1', name: 'Not started', color: 'default' },
            { id: 's2', name: 'Ongoing', color: 'blue' },
            { id: 's3', name: 'Completed', color: 'green' },
          ],
          groups: [
            { name: 'To-do', option_ids: ['s1'] },
            { name: 'In progress', option_ids: ['s2'] },
            { name: 'Complete', option_ids: ['s3'] },
          ],
        },
      },
      Credits: { id: 'cr', name: 'Credits', type: 'number', number: { format: 'number' } },
      Double: {
        id: 'db',
        name: 'Double',
        type: 'formula',
        formula: {
          expression: '{{notion:block_property:cr:00000000-0000-0000-0000-000000000000:x}} * 2',
        },
      },
      Weird: {
        id: 'wd',
        name: 'Weird',
        type: 'formula',
        formula: { expression: 'someNotionOnlyFunction()' },
      },
      Teacher: { id: 'te', name: 'Teacher', type: 'people', people: {} },
      Exams: {
        id: 'ex',
        name: 'Exams',
        type: 'relation',
        relation: {
          data_source_id: EXAMS,
          type: 'dual_property',
          dual_property: { synced_property_id: 'co', synced_property_name: 'Course' },
        },
      },
      'Exam count': {
        id: 'ec',
        name: 'Exam count',
        type: 'rollup',
        rollup: { relation_property_id: 'ex', rollup_property_id: 'title', function: 'count' },
      },
      Add: { id: 'ad', name: 'Add', type: 'button', button: {} },
    },
  },
  [EXAMS]: {
    object: 'data_source',
    id: EXAMS,
    parent: { type: 'database_id', database_id: EXAMS_DB },
    title: [text('Exams')],
    properties: {
      Name: { id: 'title', name: 'Name', type: 'title', title: {} },
      Course: {
        id: 'co',
        name: 'Course',
        type: 'relation',
        relation: {
          data_source_id: COURSES,
          type: 'dual_property',
          dual_property: { synced_property_id: 'ex', synced_property_name: 'Exams' },
        },
      },
    },
  },
};

const databases: Record<string, unknown> = {
  [COURSES_DB]: {
    object: 'database',
    id: COURSES_DB,
    parent: { type: 'page_id', page_id: DASHBOARD },
    title: [text('Courses')],
    icon: { type: 'emoji', emoji: '🎓' },
    is_inline: false,
    data_sources: [{ id: COURSES, name: 'Courses' }],
  },
  [EXAMS_DB]: {
    object: 'database',
    id: EXAMS_DB,
    parent: { type: 'workspace', workspace: true },
    title: [text('Exams')],
    is_inline: false,
    data_sources: [{ id: EXAMS, name: 'Exams' }],
  },
  // The gallery on the Dashboard: a view of Courses, not a database of its own.
  [LINKED]: {
    object: 'database',
    id: LINKED,
    parent: { type: 'page_id', page_id: DASHBOARD },
    title: [text('Current Courses')],
    is_inline: true,
    data_sources: [{ id: COURSES, name: 'Courses' }],
  },
};

const row = (
  id: string,
  source: string,
  name: string,
  properties: Record<string, unknown>,
  cover: unknown = null,
) => ({
  object: 'page',
  id,
  parent: { type: 'data_source_id', data_source_id: source },
  created_time: '2026-01-05T10:00:00.000Z',
  created_by: { id: ALICE },
  icon: null,
  cover,
  properties: { Name: title(name), ...properties },
});

const rows: Record<string, unknown[]> = {
  [COURSES]: [
    row(
      ROBOTICS,
      COURSES,
      'Robotics',
      {
        Year: { id: 'yr', type: 'select', select: { id: 'y1', name: '1st', color: 'blue' } },
        Status: { id: 'st', type: 'status', status: { id: 's2', name: 'Ongoing' } },
        Credits: { id: 'cr', type: 'number', number: 4 },
        Double: { id: 'db', type: 'formula', formula: { type: 'number', number: 8 } },
        Weird: { id: 'wd', type: 'formula', formula: { type: 'string', string: 'kept' } },
        Teacher: { id: 'te', type: 'people', people: [{ object: 'user', id: ALICE }] },
        Exams: { id: 'ex', type: 'relation', relation: [{ id: MIDTERM }] },
      },
      { type: 'file', file: { url: `${FILES}/robotics.jpg` } },
    ),
    row(VISION, COURSES, 'Vision', {
      Year: { id: 'yr', type: 'select', select: { id: 'y2', name: '2nd', color: 'green' } },
      Status: { id: 'st', type: 'status', status: { id: 's3', name: 'Completed' } },
      Credits: { id: 'cr', type: 'number', number: 3 },
    }),
  ],
  [EXAMS]: [
    row(MIDTERM, EXAMS, 'Midterm', {
      Course: { id: 'co', type: 'relation', relation: [{ id: ROBOTICS }] },
    }),
  ],
};

const pages: Record<string, unknown> = {
  [DASHBOARD]: {
    object: 'page',
    id: DASHBOARD,
    parent: { type: 'workspace', workspace: true },
    icon: { type: 'emoji', emoji: '📕' },
    cover: { type: 'external', external: { url: `${FILES}/desk.jpg` } },
    properties: { title: title('Dashboard') },
  },
  [NOTES]: {
    object: 'page',
    id: NOTES,
    parent: { type: 'page_id', page_id: DASHBOARD },
    properties: { title: title('Notes') },
  },
};

const childrenOf: Record<string, unknown[]> = {
  [DASHBOARD]: dashboardBlocks,
  [NOTES]: [
    block(nid(2001), 'paragraph', {
      rich_text: [
        text('Read chapter 3', { annotations: { bold: true } }),
        {
          type: 'mention',
          plain_text: ':party:',
          mention: {
            type: 'custom_emoji',
            custom_emoji: { id: EMOJI, name: 'party', url: `${FILES}/party.png` },
          },
          annotations: {},
        },
      ],
    }),
    block(SYNCED, 'synced_block', { synced_from: null }, [
      block(nid(2003), 'paragraph', { rich_text: [text('Exam week: no new tasks')] }),
    ]),
  ],
  [ROBOTICS]: [
    block(nid(3001), 'to_do', { rich_text: [text('Lab report')], checked: true }),
    // A copy of the synced block on Notes: Notion gives the original's children.
    block(nid(3002), 'synced_block', { synced_from: { type: 'block_id', block_id: SYNCED } }, [
      block(nid(3003), 'paragraph', { rich_text: [text('Exam week: no new tasks')] }),
    ]),
  ],
  [TEMPLATE]: [block(nid(3101), 'heading_2', { rich_text: [text('Syllabus')] })],
};
/** Nested children (`_children`), flattened for lookup by block id. */
export function flattenChildren(top: Record<string, unknown[]>): Record<string, unknown[]> {
  const out = { ...top };
  const walk = (list: unknown[]) => {
    for (const b of list as { id: string; _children?: unknown[] }[]) {
      if (b._children) {
        out[b.id] = b._children;
        walk(b._children);
      }
    }
  };
  walk(Object.values(top).flat());
  return out;
}

const view = (id: string, name: string, type: string, extra: Record<string, unknown>) => ({
  object: 'view',
  id,
  parent: { type: 'database_id', database_id: COURSES_DB },
  name,
  type,
  data_source_id: COURSES,
  filter: null,
  sorts: null,
  ...extra,
});
/** Notion's views of each database (and of the Dashboard's linked block), by its id. */
const views: Record<string, ReturnType<typeof view>[]> = {
  [COURSES_DB]: [
    view(nid(500), 'All courses', 'table', {
      sorts: [{ property: 'cr', direction: 'descending' }],
      configuration: {
        type: 'table',
        properties: [
          { property_id: 'title', visible: true, width: 280 },
          { property_id: 'st', visible: true, width: 140 },
          { property_id: 'yr', visible: true },
          { property_id: 'cr', visible: false },
        ],
        wrap_cells: true,
      },
    }),
    view(nid(501), 'By status', 'board', {
      configuration: {
        type: 'board',
        group_by: {
          type: 'status',
          property_id: 'st',
          group_by: 'group',
          sort: { type: 'manual' },
        },
      },
    }),
    view(nid(502), 'Map', 'map', { configuration: { type: 'map' } }),
  ],
  [LINKED]: [
    view(nid(510), 'Current Courses', 'gallery', {
      parent: { type: 'database_id', database_id: LINKED },
      filter: { and: [{ property: 'st', status: { equals: 'Ongoing' } }] },
      configuration: {
        type: 'gallery',
        cover: { type: 'page_cover' },
        cover_size: 'large',
        cover_aspect: 'cover',
        properties: [
          { property_id: 'title', visible: true },
          { property_id: 'yr', visible: true },
        ],
      },
    }),
  ],
};
const comment = (
  id: number,
  discussion: number,
  by: string,
  rich_text: unknown[],
  extra: Record<string, unknown> = {},
) => ({
  object: 'comment',
  id: nid(id),
  discussion_id: nid(discussion),
  created_time: `2026-02-${10 + (id % 9)}T09:00:00.000Z`,
  created_by: { object: 'user', id: by },
  rich_text,
  ...extra,
});
/** Comments by the page (or row) they're on. */
const comments: Record<string, unknown[]> = {
  [DASHBOARD]: [
    comment(801, 800, ALICE, [text('Move Quick Adds to the right?')]),
    comment(802, 800, nid(901), [
      text('Yes, '),
      {
        type: 'mention',
        plain_text: '@Alice',
        mention: { type: 'user', user: { object: 'user', id: ALICE } },
        annotations: {},
      },
    ]),
  ],
  [ROBOTICS]: [comment(811, 810, ALICE, [text('Still ongoing?')], { property_id: 'st' })],
};
const templates: Record<string, unknown[]> = {
  [COURSES]: [{ id: TEMPLATE, name: 'New course', is_default: true }],
};
const templatePages: Record<string, unknown> = {
  [TEMPLATE]: {
    object: 'page',
    id: TEMPLATE,
    parent: { type: 'data_source_id', data_source_id: COURSES },
    is_template: true,
    properties: {
      Name: title('New course'),
      Status: { id: 'st', type: 'status', status: { id: 's1', name: 'Not started' } },
      Credits: { id: 'cr', type: 'number', number: 3 },
    },
  },
};

export interface FakeAnswer {
  status: number;
  json?: unknown;
  bytes?: Uint8Array;
  headers?: Record<string, string>;
}

const list = (results: unknown[]): FakeAnswer => ({
  status: 200,
  json: { object: 'list', results, has_more: false, next_cursor: null },
});
const one = (data: unknown): FakeAnswer =>
  data
    ? { status: 200, json: data }
    : { status: 404, json: { object: 'error', code: 'object_not_found', message: 'Not found' } };

/** A fake Notion workspace: what each endpoint answers. */
export interface FakeWorkspace {
  name: string;
  pages: Record<string, unknown>;
  databases: Record<string, unknown>;
  sources: Record<string, unknown>;
  rows: Record<string, unknown[]>;
  /** Block children by parent id (nested ones under `_children`). */
  children: Record<string, unknown[]>;
  /** Views by the id of the database (or linked view block) they belong to. */
  views: Record<string, { id: string }[]>;
  templates: Record<string, unknown[]>;
  templatePages: Record<string, unknown>;
  comments: Record<string, unknown[]>;
  users: unknown[];
  emoji: unknown[];
  /** More of what search finds (rows come in search too). */
  searchExtras?: unknown[];
}

export interface FakeOptions {
  base: string;
  usersForbidden?: boolean;
  viewsForbidden?: boolean;
  /** The Notion user who connected the integration (a public integration's owner). */
  owner?: string;
}

/** How a fake workspace answers `path` (after `/v1/`, or `files/…`), with files at `base`. */
export function fakeWorkspace(
  ws: FakeWorkspace,
): (path: string, options: FakeOptions) => FakeAnswer {
  const childrenOf = flattenChildren(ws.children);
  return (path, options) => {
    const fill = (data: unknown) =>
      JSON.parse(JSON.stringify(data).replaceAll('{{base}}', options.base)) as unknown;
    const query = new URLSearchParams(path.split('?')[1] ?? '');
    path = path.replace(/^\/+/, '').replace(/^v1\//, '').replace(/\?.*$/, '');
    const forbidden: FakeAnswer = {
      status: 403,
      json: { code: 'restricted_resource', message: 'Insufficient permissions' },
    };
    if (path === 'views') {
      if (options.viewsForbidden) return forbidden;
      const key = notionId(query.get('database_id') ?? query.get('data_source_id') ?? '');
      return list((ws.views[key] ?? []).map((v) => ({ object: 'view', id: v.id })));
    }
    if (path === 'comments') return list(ws.comments[notionId(query.get('block_id') ?? '')] ?? []);
    if (path === 'custom_emojis') return list(fill(ws.emoji) as unknown[]);
    let v = /^views\/([^/]+)$/.exec(path);
    if (v)
      return one(
        Object.values(ws.views)
          .flat()
          .find((x) => x.id === v![1]),
      );
    v = /^data_sources\/([^/]+)\/templates$/.exec(path);
    if (v)
      return {
        status: 200,
        json: {
          object: 'list',
          templates: ws.templates[v[1]!] ?? [],
          has_more: false,
          next_cursor: null,
        },
      };
    if (path.startsWith('files/'))
      return { status: 200, bytes: new Uint8Array([255, 216, 255, 224]) };
    if (path === 'users/me')
      return one({
        object: 'user',
        id: 'bot',
        type: 'bot',
        bot: {
          workspace_name: ws.name,
          ...(options.owner
            ? { owner: { type: 'user', user: { object: 'user', id: options.owner } } }
            : {}),
        },
      });
    if (path === 'users') return options.usersForbidden ? forbidden : list(ws.users);
    if (path === 'search')
      return list(
        fill([
          ...Object.values(ws.pages),
          ...Object.values(ws.sources),
          ...(ws.searchExtras ?? []),
        ]) as unknown[],
      );
    let m = /^data_sources\/([^/]+)(\/query)?$/.exec(path);
    if (m) return m[2] ? list(fill(ws.rows[m[1]!] ?? []) as unknown[]) : one(ws.sources[m[1]!]);
    m = /^databases\/([^/]+)$/.exec(path);
    if (m) return one(ws.databases[m[1]!]);
    m = /^blocks\/([^/]+)\/children$/.exec(path);
    if (m)
      return list(
        fill(
          (childrenOf[m[1]!] ?? []).map((b) => ({ ...(b as object), _children: undefined })),
        ) as unknown[],
      );
    m = /^pages\/([^/]+)$/.exec(path);
    if (m) {
      const page = ws.pages[m[1]!] ?? ws.templatePages[m[1]!];
      return one(page && fill(page));
    }
    return one(null);
  };
}

/** The owner's study workspace. */
const STUDY: FakeWorkspace = {
  name: 'Study',
  pages,
  databases,
  sources,
  rows,
  children: childrenOf,
  views,
  templates,
  templatePages,
  comments,
  users: [{ object: 'user', id: ALICE, type: 'person', name: 'Alice' }],
  emoji: [{ id: EMOJI, name: 'party', url: `${FILES}/party.png` }],
  // Rows come in search too: they're found through their data source instead.
  searchExtras: rows[COURSES],
};

/** How the study workspace's fake answers `path`. */
export const fakeNotionAnswer = fakeWorkspace(STUDY);
