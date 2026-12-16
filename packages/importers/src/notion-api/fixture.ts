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

const row = (id: string, source: string, name: string, properties: Record<string, unknown>) => ({
  object: 'page',
  id,
  parent: { type: 'data_source_id', data_source_id: source },
  created_time: '2026-01-05T10:00:00.000Z',
  created_by: { id: ALICE },
  icon: null,
  cover: null,
  properties: { Name: title(name), ...properties },
});

const rows: Record<string, unknown[]> = {
  [COURSES]: [
    row(ROBOTICS, COURSES, 'Robotics', {
      Year: { id: 'yr', type: 'select', select: { id: 'y1', name: '1st', color: 'blue' } },
      Status: { id: 'st', type: 'status', status: { id: 's2', name: 'Ongoing' } },
      Credits: { id: 'cr', type: 'number', number: 4 },
      Double: { id: 'db', type: 'formula', formula: { type: 'number', number: 8 } },
      Weird: { id: 'wd', type: 'formula', formula: { type: 'string', string: 'kept' } },
      Teacher: { id: 'te', type: 'people', people: [{ object: 'user', id: ALICE }] },
      Exams: { id: 'ex', type: 'relation', relation: [{ id: MIDTERM }] },
    }),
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
      rich_text: [text('Read chapter 3', { annotations: { bold: true } })],
    }),
  ],
  [ROBOTICS]: [block(nid(3001), 'to_do', { rich_text: [text('Lab report')], checked: true })],
};
// Nested children, flattened for lookup.
const walk = (list: unknown[]) => {
  for (const b of list as { id: string; _children?: unknown[] }[]) {
    if (b._children) {
      childrenOf[b.id] = b._children;
      walk(b._children);
    }
  }
};
walk(dashboardBlocks);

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

/** How the fake answers `path` (after `/v1/`, or `files/…`), with files at `base`. */
export function fakeNotionAnswer(
  path: string,
  options: { base: string; usersForbidden?: boolean },
): FakeAnswer {
  const fill = (data: unknown) =>
    JSON.parse(JSON.stringify(data).replaceAll('{{base}}', options.base)) as unknown;
  path = path.replace(/^\/+/, '').replace(/^v1\//, '').replace(/\?.*$/, '');
  if (path.startsWith('files/'))
    return { status: 200, bytes: new Uint8Array([255, 216, 255, 224]) };
  if (path === 'users/me')
    return one({ object: 'user', id: 'bot', type: 'bot', bot: { workspace_name: 'Study' } });
  if (path === 'users')
    return options.usersForbidden
      ? { status: 403, json: { code: 'restricted_resource', message: 'Insufficient permissions' } }
      : list([{ object: 'user', id: ALICE, type: 'person', name: 'Alice' }]);
  if (path === 'search')
    // Rows come in search too: they're found through their data source instead.
    return list(
      fill([...Object.values(pages), ...Object.values(sources), ...rows[COURSES]!]) as unknown[],
    );
  let m = /^data_sources\/([^/]+)(\/query)?$/.exec(path);
  if (m) return m[2] ? list(rows[m[1]!] ?? []) : one(sources[m[1]!]);
  m = /^databases\/([^/]+)$/.exec(path);
  if (m) return one(databases[m[1]!]);
  m = /^blocks\/([^/]+)\/children$/.exec(path);
  if (m)
    return list((childrenOf[m[1]!] ?? []).map((b) => ({ ...(b as object), _children: undefined })));
  m = /^pages\/([^/]+)$/.exec(path);
  if (m) return one(pages[m[1]!] && fill(pages[m[1]!]));
  return one(null);
}
