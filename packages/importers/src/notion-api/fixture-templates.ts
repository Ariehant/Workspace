/**
 * Notion's gallery templates as they are when first added to a workspace: no rows, only
 * their databases, views, templates and pages. Projects & Tasks (sub-items, dependencies,
 * formulas over related tasks, a rollup of a formula, "My tasks"), a Habit tracker (a
 * chart), a Reading list (a gallery with covers from a property, progress bars), Finance
 * (a dashboard, rollups of formulas, currencies), Meeting notes (an untitled database,
 * templates with AI meeting notes, a form, property types we don't have) and a Weekly
 * planner page with most block types. For the unit tests and the desktop's E2E.
 */
import { block, fakeWorkspace, nid, text, type FakeWorkspace } from './fixture';

const ZERO = '00000000-0000-0000-0000-000000000000';
/** A formula's reference to a property, as Notion's API writes it (optionally its source's). */
const ref = (id: string, source = ZERO) => `{{notion:block_property:${id}:${ZERO}:${source}}}`;
const title = (content: string) => ({ id: 'title', type: 'title', title: [text(content)] });

export const HOME_PT = nid(0x5001);
export const PROJECTS_DB = nid(0x5010);
export const PROJECTS = nid(0x5011);
export const TASKS_DB = nid(0x5020);
export const TASKS = nid(0x5021);
export const MY_TASKS = nid(0x5030);
export const HABITS_DB = nid(0x5040);
export const HABITS = nid(0x5041);
export const READING_DB = nid(0x5050);
export const READING = nid(0x5051);
export const HOME_F = nid(0x5060);
export const ACCOUNTS_DB = nid(0x5061);
export const ACCOUNTS = nid(0x5062);
export const TRANSACTIONS_DB = nid(0x5063);
export const TRANSACTIONS = nid(0x5064);
export const MEETINGS_DB = nid(0x5070);
export const MEETINGS = nid(0x5071);
export const PLANNER = nid(0x5080);
export const TODAY = nid(0x5081);
export const UNTITLED = nid(0x5082);
const UNSHARED_DB = nid(0x5099);
const UNSHARED_PAGE = nid(0x5098);
export const ALEX = nid(0x5900);

const T_NEW = nid(0x5101);
const T_BUG = nid(0x5102);
const T_DAY = nid(0x5103);
const T_BOOK = nid(0x5104);
const T_SYNC = nid(0x5105);
const T_ONE = nid(0x5106);
const T_PROJ = nid(0x5107);
/** The Tasks view inside the Projects template: this project's tasks. */
export const PROJ_TASKS = nid(0x5083);

const status = (id: string, groups: [string, [string, string, string][]][]) => ({
  id,
  type: 'status',
  status: {
    options: groups.flatMap(([, list]) =>
      list.map(([oid, name, color]) => ({ id: oid, name, color })),
    ),
    groups: groups.map(([name, list]) => ({ name, option_ids: list.map(([oid]) => oid) })),
  },
});
const select = (id: string, names: [string, string][], type = 'select') => ({
  id,
  type,
  [type]: { options: names.map(([name, color], i) => ({ id: `${id}${i}`, name, color })) },
});
const relation = (id: string, to: string, synced: string, syncedName: string) => ({
  id,
  type: 'relation',
  relation: {
    data_source_id: to,
    type: 'dual_property',
    dual_property: { synced_property_id: synced, synced_property_name: syncedName },
  },
});
const formula = (id: string, expression: string) => ({
  id,
  type: 'formula',
  formula: { expression },
});
const named = (props: Record<string, Record<string, unknown>>) =>
  Object.fromEntries(Object.entries(props).map(([name, p]) => [name, { name, ...p }]));
const source = (
  id: string,
  database: string,
  name: string,
  properties: Record<string, unknown>,
) => ({
  object: 'data_source',
  id,
  parent: { type: 'database_id', database_id: database },
  title: name ? [text(name)] : [],
  properties,
});
const database = (
  id: string,
  parent: unknown,
  name: string,
  sourceId: string,
  extra: Record<string, unknown> = {},
) => ({
  object: 'database',
  id,
  parent,
  title: name ? [text(name)] : [],
  is_inline: false,
  data_sources: [{ id: sourceId, name }],
  ...extra,
});
const onPage = (page: string) => ({ type: 'page_id', page_id: page });
const WORKSPACE = { type: 'workspace', workspace: true };

// --- Projects & Tasks ------------------------------------------------------------------

const projects = source(
  PROJECTS,
  PROJECTS_DB,
  'Projects',
  named({
    'Project name': { id: 'title', type: 'title', title: {} },
    Status: status('pst', [
      ['To-do', [['p1', 'Planning', 'gray']]],
      [
        'In progress',
        [
          ['p2', 'In progress', 'blue'],
          ['p3', 'Paused', 'yellow'],
        ],
      ],
      [
        'Complete',
        [
          ['p4', 'Done', 'green'],
          ['p5', 'Canceled', 'red'],
        ],
      ],
    ]),
    Owner: { id: 'pow', type: 'people', people: {} },
    Dates: { id: 'pdt', type: 'date', date: {} },
    // Same id as Tasks' "Priority": ids are only unique within a data source.
    Importance: select('pri', [
      ['High', 'red'],
      ['Medium', 'yellow'],
      ['Low', 'gray'],
    ]),
    Tasks: relation('ptk', TASKS, 'tpj', 'Project'),
    Completion: {
      id: 'pcp',
      type: 'rollup',
      rollup: {
        relation_property_id: 'ptk',
        rollup_property_id: 'tdn',
        function: 'percent_checked',
      },
    },
    // Notion's per-group count (a bar of statuses): we have nothing like it.
    'Task status': {
      id: 'pts',
      type: 'rollup',
      rollup: {
        relation_property_id: 'ptk',
        rollup_property_id: 'tst',
        function: 'count_per_group',
      },
    },
    Progress: formula(
      'ppg',
      `${ref('ptk')}.filter(current.${ref('tdn', TASKS)}).length() / max(${ref('ptk')}.length(), 1)`,
    ),
    'Open tasks': formula(
      'pot',
      `${ref('ptk')}.filter(current.${ref('tst')} != "Done").map(current.${ref('title', TASKS)}).join(", ")`,
    ),
    Summary: { id: 'psm', type: 'rich_text', rich_text: {} },
    Created: { id: 'pct', type: 'created_time', created_time: {} },
  }),
);

const tasks = source(
  TASKS,
  TASKS_DB,
  'Tasks',
  named({
    'Task name': { id: 'title', type: 'title', title: {} },
    Status: status('tst', [
      ['To-do', [['t1', 'Not started', 'default']]],
      ['In progress', [['t2', 'In progress', 'blue']]],
      ['Complete', [['t3', 'Done', 'green']]],
    ]),
    Assignee: { id: 'tas', type: 'people', people: {} },
    Due: { id: 'tdu', type: 'date', date: {} },
    Priority: select('pri', [
      ['High', 'red'],
      ['Low', 'gray'],
    ]),
    Project: relation('tpj', PROJECTS, 'ptk', 'Tasks'),
    'Parent item': relation('tpi', TASKS, 'tsi', 'Sub-item'),
    'Sub-item': relation('tsi', TASKS, 'tpi', 'Parent item'),
    'Blocked by': relation('tbb', TASKS, 'tbg', 'Blocking'),
    Blocking: relation('tbg', TASKS, 'tbb', 'Blocked by'),
    Done: formula('tdn', `${ref('tst')} == "Done"`),
    'Task ID': { id: 'tid', type: 'unique_id', unique_id: { prefix: 'TASK' } },
    Tags: select(
      'ttg',
      [
        ['Bug', 'red'],
        ['Feature', 'blue'],
      ],
      'multi_select',
    ),
    Overdue: formula(
      'tov',
      `if(empty(${ref('tdu')}), "", if(${ref('tdu')} < now() and not ${ref('tdn')}, "⚠️ Overdue", ""))`,
    ),
    'Days left': formula('tdl', `dateBetween(${ref('tdu')}, now(), "days")`),
    // A property of the related project, found by its data source in the token.
    'Project importance': formula(
      'tpm',
      `${ref('tpj')}.map(current.${ref('pri', PROJECTS)}).join(", ")`,
    ),
    'Last edited': { id: 'tle', type: 'last_edited_time', last_edited_time: {} },
    'Created by': { id: 'tcb', type: 'created_by', created_by: {} },
  }),
);

// --- Habit tracker -------------------------------------------------------------------

const habits = source(
  HABITS,
  HABITS_DB,
  'Habit tracker',
  named({
    Day: { id: 'title', type: 'title', title: {} },
    Date: { id: 'hdt', type: 'date', date: {} },
    Exercise: { id: 'hex', type: 'checkbox', checkbox: {} },
    Read: { id: 'hrd', type: 'checkbox', checkbox: {} },
    Meditate: { id: 'hmd', type: 'checkbox', checkbox: {} },
    Score: formula(
      'hsc',
      `(toNumber(${ref('hex')}) + toNumber(${ref('hrd')}) + toNumber(${ref('hmd')})) / 3`,
    ),
    Bar: formula(
      'hbr',
      `"●".repeat(round(${ref('hsc')} * 5)) + "○".repeat(5 - round(${ref('hsc')} * 5))`,
    ),
    Week: formula('hwk', `"Week " + format(week(${ref('hdt')}))`),
  }),
);

// --- Reading list --------------------------------------------------------------------

const reading = source(
  READING,
  READING_DB,
  'Reading list',
  named({
    Title: { id: 'title', type: 'title', title: {} },
    Author: { id: 'rau', type: 'rich_text', rich_text: {} },
    Type: select('rty', [
      ['Book', 'blue'],
      ['Article', 'green'],
      ['Podcast', 'purple'],
    ]),
    Status: status('rst', [
      ['To-do', [['r1', 'Want to read', 'default']]],
      ['In progress', [['r2', 'Reading', 'blue']]],
      ['Complete', [['r3', 'Read', 'green']]],
    ]),
    Cover: { id: 'rcv', type: 'files', files: {} },
    Rating: select('rrt', [
      ['⭐', 'yellow'],
      ['⭐⭐⭐', 'yellow'],
      ['⭐⭐⭐⭐⭐', 'yellow'],
    ]),
    Pages: { id: 'rpg', type: 'number', number: { format: 'number' } },
    'Pages read': { id: 'a%3Ab', type: 'number', number: { format: 'number' } },
    Progress: formula(
      'rpb',
      `if(${ref('rpg')} > 0, slice("●●●●●●●●●●", 0, round(${ref('a%253Ab')} / ${ref('rpg')} * 10)) + slice("○○○○○○○○○○", 0, 10 - round(${ref('a%253Ab')} / ${ref('rpg')} * 10)), "")`,
    ),
    Percent: formula('rpc', `round(${ref('a%253Ab')} / ${ref('rpg')} * 100) / 100`),
    Link: { id: 'rln', type: 'url', url: {} },
    Started: { id: 'rsd', type: 'date', date: {} },
  }),
);

// --- Finance -------------------------------------------------------------------------

const transactions = source(
  TRANSACTIONS,
  TRANSACTIONS_DB,
  'Transactions',
  named({
    Name: { id: 'title', type: 'title', title: {} },
    Amount: { id: 'xam', type: 'number', number: { format: 'rupee' } },
    Type: select('xty', [
      ['Income', 'green'],
      ['Expense', 'red'],
    ]),
    Category: select('xca', [
      ['Food', 'orange'],
      ['Rent', 'brown'],
      ['Salary', 'green'],
    ]),
    Date: { id: 'xdt', type: 'date', date: {} },
    Account: relation('xac', ACCOUNTS, 'atx', 'Transactions'),
    Signed: formula('xsg', `if(${ref('xty')} == "Expense", -${ref('xam')}, ${ref('xam')})`),
    Fee: { id: 'xfe', type: 'number', number: { format: 'canadian_dollar' } },
    Rate: { id: 'xrt', type: 'number', number: { format: 'percent' } },
  }),
);

const accounts = source(
  ACCOUNTS,
  ACCOUNTS_DB,
  'Accounts',
  named({
    Name: { id: 'title', type: 'title', title: {} },
    Transactions: relation('atx', TRANSACTIONS, 'xac', 'Account'),
    // A rollup of a formula on the other side.
    Balance: {
      id: 'abl',
      type: 'rollup',
      rollup: { relation_property_id: 'atx', rollup_property_id: 'xsg', function: 'sum' },
    },
    Count: {
      id: 'acn',
      type: 'rollup',
      rollup: { relation_property_id: 'atx', rollup_property_id: 'title', function: 'count' },
    },
    Total: formula('att', `${ref('atx')}.map(current.${ref('xsg')}).sum()`),
    Average: formula('aav', `${ref('abl')} / max(${ref('acn')}, 1)`),
    Health: formula('ahl', `if(${ref('abl')} < 0, "🔴", "🟢")`),
  }),
);

// --- Meeting notes -------------------------------------------------------------------

const meetings = source(
  MEETINGS,
  MEETINGS_DB,
  '',
  named({
    Name: { id: 'title', type: 'title', title: {} },
    Date: { id: 'mdt', type: 'date', date: {} },
    Attendees: { id: 'mat', type: 'people', people: {} },
    Type: select('mty', [
      ['Standup', 'blue'],
      ['1:1', 'purple'],
    ]),
    'Created by': { id: 'mcb', type: 'created_by', created_by: {} },
    Location: { id: 'mpl', type: 'place', place: {} },
    Verification: { id: 'mvf', type: 'verification', verification: {} },
  }),
);

const sources: Record<string, unknown> = {
  [PROJECTS]: projects,
  [TASKS]: tasks,
  [HABITS]: habits,
  [READING]: reading,
  [TRANSACTIONS]: transactions,
  [ACCOUNTS]: accounts,
  [MEETINGS]: meetings,
};

const databases: Record<string, unknown> = {
  [PROJECTS_DB]: database(PROJECTS_DB, onPage(HOME_PT), 'Projects', PROJECTS, {
    icon: { type: 'emoji', emoji: '🗂️' },
  }),
  [TASKS_DB]: database(TASKS_DB, onPage(HOME_PT), 'Tasks', TASKS, {
    icon: { type: 'emoji', emoji: '✅' },
  }),
  // "My tasks" on the Projects & Tasks page: a view of Tasks.
  [MY_TASKS]: database(MY_TASKS, onPage(HOME_PT), 'My tasks', TASKS, { is_inline: true }),
  [HABITS_DB]: database(HABITS_DB, WORKSPACE, 'Habit tracker', HABITS),
  [READING_DB]: database(READING_DB, WORKSPACE, 'Reading list', READING, {
    icon: { type: 'emoji', emoji: '📚' },
  }),
  [TRANSACTIONS_DB]: database(TRANSACTIONS_DB, onPage(HOME_F), 'Transactions', TRANSACTIONS),
  [ACCOUNTS_DB]: database(ACCOUNTS_DB, onPage(HOME_F), 'Accounts', ACCOUNTS),
  [MEETINGS_DB]: database(MEETINGS_DB, WORKSPACE, '', MEETINGS),
  // In the Projects template: the project's own tasks.
  [PROJ_TASKS]: database(PROJ_TASKS, onPage(T_PROJ), 'Tasks', TASKS, { is_inline: true }),
  // "Today" on the planner: another view of Tasks.
  [TODAY]: database(TODAY, onPage(PLANNER), 'Today', TASKS, { is_inline: true }),
};

const page = (id: string, parent: unknown, name: string, icon?: string) => ({
  object: 'page',
  id,
  parent,
  icon: icon ? { type: 'emoji', emoji: icon } : null,
  cover: null,
  properties: { title: title(name) },
});

const pages: Record<string, unknown> = {
  [HOME_PT]: page(HOME_PT, WORKSPACE, 'Projects & Tasks', '✅'),
  [HOME_F]: page(HOME_F, WORKSPACE, 'Finance', '💰'),
  [PLANNER]: page(PLANNER, WORKSPACE, 'Weekly planner', '🗓️'),
  [UNTITLED]: page(UNTITLED, onPage(PLANNER), ''),
};

let n = 0x6000;
const b = (type: string, data: Record<string, unknown> = {}, children?: unknown[]) =>
  block(nid(n++), type, data, children);
const p = (s: string) => b('paragraph', { rich_text: s ? [text(s)] : [] });
const todo = (s: string) => b('to_do', { rich_text: [text(s)], checked: false });

const children: Record<string, unknown[]> = {
  [HOME_PT]: [
    b('callout', {
      rich_text: [text('Start here: add a project, then its tasks.')],
      icon: { type: 'emoji', emoji: '👋' },
    }),
    block(MY_TASKS, 'child_database', { title: 'My tasks' }),
    block(PROJECTS_DB, 'child_database', { title: 'Projects' }),
    block(TASKS_DB, 'child_database', { title: 'Tasks' }),
  ],
  [HOME_F]: [
    b('heading_1', { rich_text: [text('Money')] }),
    block(ACCOUNTS_DB, 'child_database', { title: 'Accounts' }),
    block(TRANSACTIONS_DB, 'child_database', { title: 'Transactions' }),
  ],
  [PLANNER]: [
    b('heading_1', { rich_text: [text('This week')] }),
    b('column_list', {}, [
      b('column', {}, [b('heading_3', { rich_text: [text('Monday')] }), todo('Plan the week')]),
      b('column', {}, [b('heading_3', { rich_text: [text('Tuesday')] }), todo('')]),
      b('column', {}, [
        b('heading_3', { rich_text: [text('Wednesday')] }),
        b('column_list', {}, [b('column', {}, [todo('Nested')]), b('column', {}, [p('')])]),
      ]),
    ]),
    b('template', { rich_text: [text('Add a day')] }, [
      b('heading_3', { rich_text: [text('Day')] }),
      todo(''),
    ]),
    b('heading_2', { rich_text: [text('Notes')], is_toggleable: true }, [
      p('Toggle heading content'),
    ]),
    b('table', { table_width: 2, has_column_header: true, has_row_header: false }, [
      b('table_row', { cells: [[text('Habit')], [text('Goal')]] }),
      b('table_row', { cells: [[text('Read')], [text('20 pages')]] }),
    ]),
    b('synced_block', { synced_from: null }, [p('Focus: one thing at a time')]),
    b('quote', { rich_text: [text('Plans are nothing; planning is everything.')] }),
    b('code', { rich_text: [text('print("hello")')], language: 'python' }),
    b('equation', { expression: 'E = mc^2' }),
    b('divider'),
    b('bookmark', { url: 'https://example.com/planning', caption: [] }),
    b('embed', { url: 'https://example.com/embed' }),
    b('toggle', { rich_text: [text('Ideas')] }, [
      b('bulleted_list_item', { rich_text: [text('One')] }),
    ]),
    b('numbered_list_item', { rich_text: [text('First')] }),
    b('table_of_contents', {}),
    block(TODAY, 'child_database', { title: 'Today' }),
    b('link_to_page', { type: 'database_id', database_id: HABITS_DB }),
    b('link_to_page', { type: 'page_id', page_id: UNSHARED_PAGE }),
    block(UNSHARED_DB, 'child_database', { title: 'Private' }),
    b('unsupported', { block_type: 'button' }),
    b('unsupported', { block_type: 'form' }),
    block(UNTITLED, 'child_page', { title: '' }),
  ],
  [T_NEW]: [b('heading_2', { rich_text: [text('Notes')] }), todo('First step')],
  [T_BUG]: [
    b('heading_2', { rich_text: [text('Steps to reproduce')] }),
    b('numbered_list_item', { rich_text: [text('')] }),
  ],
  [T_DAY]: [todo('Exercise'), todo('Read')],
  [T_BOOK]: [b('heading_2', { rich_text: [text('Highlights')] }), b('quote', { rich_text: [] })],
  [T_SYNC]: [
    b('heading_2', { rich_text: [text('Agenda')] }),
    todo(''),
    b('toggle', { rich_text: [text('Notes')] }, [p('')]),
    b('meeting_notes', { title: [text('AI meeting notes')] }, [p('Summary goes here')]),
  ],
  [T_ONE]: [b('heading_2', { rich_text: [text('Talking points')] })],
  [T_PROJ]: [
    b('heading_2', { rich_text: [text('Goal')] }),
    p(''),
    block(PROJ_TASKS, 'child_database', { title: 'Tasks' }),
  ],
  [UNTITLED]: [p('A page someone never named')],
};

// --- Views ---------------------------------------------------------------------------

let v = 0x7000;
const view = (
  database: string,
  sourceId: string,
  name: string,
  type: string,
  extra: Record<string, unknown> = {},
) => ({
  object: 'view',
  id: nid(v++),
  parent: { type: 'database_id', database_id: database },
  name,
  type,
  data_source_id: sourceId,
  filter: null,
  sorts: null,
  configuration: { type },
  ...extra,
});

const txChart = view(TRANSACTIONS_DB, TRANSACTIONS, 'By category', 'chart', {
  configuration: {
    type: 'chart',
    chart_type: 'donut',
    x_axis: { type: 'select', property_id: 'xca', sort: { type: 'manual' } },
    y_axis: { aggregator: 'sum', property_id: 'xam' },
    legend_position: 'right',
  },
});
const txTable = view(TRANSACTIONS_DB, TRANSACTIONS, 'By month', 'table', {
  sorts: [{ property: 'xdt', direction: 'descending' }],
  configuration: {
    type: 'table',
    group_by: { type: 'date', property_id: 'xdt', group_by: 'month', sort: { type: 'descending' } },
  },
});

const views: Record<string, { id: string }[]> = {
  [PROJECTS_DB]: [
    view(PROJECTS_DB, PROJECTS, 'All projects', 'table', {
      sorts: [{ property: 'pdt', direction: 'ascending' }],
      configuration: {
        type: 'table',
        properties: [
          { property_id: 'title', visible: true, width: 260 },
          { property_id: 'pst', visible: true },
          { property_id: 'ppg', visible: true },
          { property_id: 'pdt', visible: true },
        ],
      },
    }),
    view(PROJECTS_DB, PROJECTS, 'Board', 'board', {
      configuration: {
        type: 'board',
        group_by: {
          type: 'status',
          property_id: 'pst',
          group_by: 'option',
          sort: { type: 'manual' },
        },
      },
    }),
    view(PROJECTS_DB, PROJECTS, 'Timeline', 'timeline', {
      configuration: {
        type: 'timeline',
        date_property_id: 'pdt',
        preference: { zoom_level: 'month' },
        show_table: true,
      },
    }),
  ],
  [TASKS_DB]: [
    view(TASKS_DB, TASKS, 'All tasks', 'table'),
    view(TASKS_DB, TASKS, 'By status', 'board', {
      configuration: {
        type: 'board',
        group_by: {
          type: 'status',
          property_id: 'tst',
          group_by: 'group',
          sort: { type: 'manual' },
        },
      },
    }),
    view(TASKS_DB, TASKS, 'Due this week', 'list', {
      filter: {
        and: [
          { property: 'tdu', date: { this_week: {} } },
          { property: 'tdn', formula: { checkbox: { equals: false } } },
        ],
      },
    }),
    view(TASKS_DB, TASKS, 'Calendar', 'calendar', {
      configuration: { type: 'calendar', date_property_id: 'tdu', view_range: 'month' },
    }),
    view(TASKS_DB, TASKS, 'Added this week', 'table', {
      filter: { timestamp: 'created_time', created_time: { past_week: {} } },
      sorts: [{ timestamp: 'created_time', direction: 'descending' }],
    }),
    view(TASKS_DB, TASKS, 'Report a bug', 'form'),
    view(TASKS_DB, TASKS, 'Workload', 'chart', {
      configuration: {
        type: 'chart',
        chart_type: 'column',
        x_axis: { type: 'status', property_id: 'tst', sort: { type: 'manual' } },
        y_axis: { aggregator: 'count' },
        stack_by: { type: 'select', property_id: 'pri' },
      },
    }),
  ],
  [MY_TASKS]: [
    view(MY_TASKS, TASKS, 'My tasks', 'board', {
      parent: { type: 'database_id', database_id: MY_TASKS },
      filter: {
        and: [
          { property: 'tas', people: { contains: 'me' } },
          { property: 'tst', status: { does_not_equal: 'Done' } },
        ],
      },
      configuration: {
        type: 'board',
        group_by: {
          type: 'status',
          property_id: 'tst',
          group_by: 'option',
          sort: { type: 'manual' },
        },
      },
    }),
  ],
  [PROJ_TASKS]: [
    view(PROJ_TASKS, TASKS, 'Tasks', 'table', {
      parent: { type: 'database_id', database_id: PROJ_TASKS },
      // "Project contains this page": the template's own page, a new page in each copy.
      filter: {
        and: [
          { property: 'tpj', relation: { contains: T_PROJ } },
          { property: 'tdn', formula: { checkbox: { equals: false } } },
        ],
      },
    }),
  ],
  [TODAY]: [
    view(TODAY, TASKS, 'Today', 'list', {
      parent: { type: 'database_id', database_id: TODAY },
      filter: { property: 'tdu', date: { equals: 'today' } },
    }),
  ],
  [HABITS_DB]: [
    view(HABITS_DB, HABITS, 'This week', 'table', {
      filter: { property: 'hdt', date: { this_week: {} } },
      sorts: [{ property: 'hdt', direction: 'ascending' }],
    }),
    view(HABITS_DB, HABITS, 'Calendar', 'calendar', {
      configuration: { type: 'calendar', date_property_id: 'hdt' },
    }),
    view(HABITS_DB, HABITS, 'Progress', 'chart', {
      configuration: {
        type: 'chart',
        chart_type: 'line',
        x_axis: { type: 'date', property_id: 'hdt', group_by: 'week' },
        y_axis: { aggregator: 'average', property_id: 'hsc' },
      },
    }),
  ],
  [READING_DB]: [
    view(READING_DB, READING, 'Gallery', 'gallery', {
      configuration: {
        type: 'gallery',
        cover: { type: 'property', property_id: 'rcv' },
        cover_size: 'medium',
        cover_aspect: 'contain',
        properties: [
          { property_id: 'title', visible: true },
          { property_id: 'rau', visible: true },
          { property_id: 'rpb', visible: true },
        ],
      },
    }),
    view(READING_DB, READING, 'By status', 'board', {
      configuration: {
        type: 'board',
        group_by: {
          type: 'status',
          property_id: 'rst',
          group_by: 'option',
          sort: { type: 'manual' },
        },
      },
    }),
    view(READING_DB, READING, 'Reading now', 'list', {
      filter: { property: 'rst', status: { equals: 'Reading' } },
    }),
  ],
  [TRANSACTIONS_DB]: [
    view(TRANSACTIONS_DB, TRANSACTIONS, 'Overview', 'dashboard', {
      configuration: {
        type: 'dashboard',
        rows: [{ widgets: [{ view_id: txChart.id }, { view_id: txTable.id }] }],
      },
    }),
    txChart,
    txTable,
    view(TRANSACTIONS_DB, TRANSACTIONS, 'Expenses', 'table', {
      filter: { property: 'xty', select: { equals: 'Expense' } },
    }),
  ],
  [ACCOUNTS_DB]: [view(ACCOUNTS_DB, ACCOUNTS, 'Accounts', 'table')],
  [MEETINGS_DB]: [
    view(MEETINGS_DB, MEETINGS, 'Recent', 'table', {
      filter: { property: 'mdt', date: { on_or_after: 'one_week_ago' } },
      sorts: [{ property: 'mdt', direction: 'descending' }],
    }),
    view(MEETINGS_DB, MEETINGS, 'Calendar', 'calendar', {
      configuration: { type: 'calendar', date_property_id: 'mdt' },
    }),
    view(MEETINGS_DB, MEETINGS, 'Log a meeting', 'form'),
  ],
};

// --- Templates -----------------------------------------------------------------------

const templatePage = (
  id: string,
  sourceId: string,
  name: string,
  properties: Record<string, unknown> = {},
) => ({
  object: 'page',
  id,
  parent: { type: 'data_source_id', data_source_id: sourceId },
  is_template: true,
  icon: null,
  cover: null,
  properties: { title: title(name), ...properties },
});

const templates: Record<string, unknown[]> = {
  [PROJECTS]: [{ id: T_PROJ, name: 'New project', is_default: true }],
  [TASKS]: [
    { id: T_NEW, name: 'New task', is_default: true },
    { id: T_BUG, name: 'Bug report', is_default: false },
  ],
  [HABITS]: [{ id: T_DAY, name: 'New day', is_default: true }],
  [READING]: [{ id: T_BOOK, name: 'Book', is_default: true }],
  [MEETINGS]: [
    { id: T_SYNC, name: 'Weekly sync', is_default: true },
    { id: T_ONE, name: '1:1', is_default: false },
  ],
};

const templatePages: Record<string, unknown> = {
  [T_PROJ]: templatePage(T_PROJ, PROJECTS, 'New project'),
  [T_NEW]: templatePage(T_NEW, TASKS, 'New task', {
    Status: { id: 'tst', type: 'status', status: { id: 't1', name: 'Not started' } },
  }),
  [T_BUG]: templatePage(T_BUG, TASKS, 'Bug report', {
    Priority: { id: 'pri', type: 'select', select: { id: 'pri0', name: 'High' } },
    Tags: { id: 'ttg', type: 'multi_select', multi_select: [{ id: 'ttg0', name: 'Bug' }] },
  }),
  [T_DAY]: templatePage(T_DAY, HABITS, 'New day'),
  [T_BOOK]: templatePage(T_BOOK, READING, 'Book', {
    Type: { id: 'rty', type: 'select', select: { id: 'rty0', name: 'Book' } },
    Status: { id: 'rst', type: 'status', status: { id: 'r1', name: 'Want to read' } },
  }),
  [T_SYNC]: templatePage(T_SYNC, MEETINGS, 'Weekly sync', {
    Type: { id: 'mty', type: 'select', select: { id: 'mty0', name: 'Standup' } },
  }),
  [T_ONE]: templatePage(T_ONE, MEETINGS, '1:1'),
};

/** Notion's gallery templates, blank. */
export const TEMPLATES: FakeWorkspace = {
  name: 'Templates',
  pages,
  databases,
  sources,
  rows: {},
  children,
  views,
  templates,
  templatePages,
  comments: {},
  users: [
    {
      object: 'user',
      id: ALEX,
      type: 'person',
      name: 'Alex',
      person: { email: 'alex@example.com' },
    },
    { object: 'user', id: nid(0x5901), type: 'bot', name: 'Zapier', bot: {} },
  ],
  emoji: [],
};

/** How the templates workspace's fake answers `path`. */
export const fakeTemplatesAnswer = fakeWorkspace(TEMPLATES);
