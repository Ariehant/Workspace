import { listPages } from '@workspace/core';
import {
  ComputedCache,
  DatabaseHandle,
  ME,
  addRow,
  addRowFromTemplate,
  formatNumber,
  readDatabase,
  setCell,
  setRelation,
  templatesOf,
  type DatabaseSnapshot,
  type Property,
} from '@workspace/database';
import { contentJson, type JSONContent } from '@workspace/editor';
import { beforeAll, describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import type { ImportReport, ImportTarget } from '../import';
import { NotionClient } from './client';
import { fakeTemplatesAnswer } from './fixture-templates';
import { importNotionApi } from './import';

/**
 * Notion's gallery templates, as they are when added to a workspace (no rows): they come
 * across whole, and work once filled in.
 */

function setup() {
  const base = 'https://notion.test';
  const client = new NotionClient({
    token: 'ntn_test',
    base,
    sleep: async () => {},
    perSecond: 1000,
    fetch: (async (input: string | URL | Request) => {
      const url = new URL(String(input));
      const answer = fakeTemplatesAnswer(url.pathname + url.search, { base });
      return answer.bytes
        ? new Response(answer.bytes as Uint8Array<ArrayBuffer>, { status: answer.status })
        : new Response(JSON.stringify(answer.json), {
            status: answer.status,
            headers: { 'content-type': 'application/json' },
          });
    }) as typeof fetch,
  });
  const workspace = new Y.Doc();
  const docs = new Map<string, Y.Doc>();
  const t: ImportTarget = {
    workspace,
    doc: (id) => {
      if (!docs.has(id)) docs.set(id, new Y.Doc());
      return docs.get(id)!;
    },
    storeFile: () => 'file',
  };
  return { client, t, workspace, docs };
}

const types = (content: JSONContent[]): string[] =>
  content.flatMap((n) => [n.type!, ...types(n.content ?? [])]);

let report: ImportReport;
let docs: Map<string, Y.Doc>;
let workspace: Y.Doc;

beforeAll(async () => {
  const s = setup();
  docs = s.docs;
  workspace = s.workspace;
  report = await importNotionApi(s.client, s.t, { title: 'Notion' });
});

const pageOf = (title: string, kind = 'page') =>
  listPages(workspace).find((p) => p.title === title && p.kind === kind)!;
const db = (title: string) => {
  const id = pageOf(title, 'database').id;
  const doc = docs.get(id)!;
  const snapshot = readDatabase(doc);
  const prop = (name: string): Property => {
    const found = snapshot.properties.find((p) => p.name === name);
    if (!found) throw new Error(`No ${name} in ${title}`);
    return found;
  };
  const view = (name: string) => snapshot.views.find((v) => v.name === name)!;
  const option = (property: string, name: string) =>
    prop(property).config.options!.find((o) => o.name === name)!.id;
  return { id, doc, snapshot, prop, view, option };
};

describe('Notion’s gallery templates, blank', () => {
  it('come across whole', () => {
    expect(report).toMatchObject({ pages: 4, databases: 7, rows: 0, views: 27, templates: 7 });
    // What can't come across is named, and nothing else.
    expect(report.warnings).toEqual([
      'A template button on “Weekly planner” came across as a toggle of its blocks',
      'Links to pages that weren’t imported were left out',
      "A database on “Weekly planner” (“Private”) isn't shared with the integration, so it was left out",
      "“Weekly planner” had buttons: Notion doesn't share what they do, so they need making again (a note marks each)",
      "“Weekly planner” had a form block Notion doesn't share (a note marks it)",
      '“Location” in “Untitled” (a Notion place) came across as text',
      '“Verification” in “Untitled” (a Notion verification) came across as text',
      'The rollup “Task status” in “Projects” (count_per_group) shows the related values instead',
      'The form view “Report a bug” in “Tasks” came across as a table',
      'The form view “Log a meeting” in “Untitled” came across as a table',
      "“Weekly sync” had a meeting notes block Notion doesn't share (a note marks it)",
      "A filter on “Project” in “a view of Tasks” names a page that didn't come across, or the template's own page, so it was left out: set it on each new page",
    ]);
  });

  it('keep every formula as a formula, and rollups of formulas', () => {
    const formulas = [...docs.values()].flatMap((doc) =>
      readDatabase(doc).properties.filter((p) => p.type === 'formula'),
    );
    expect(formulas.map((f) => f.name).sort()).toEqual(
      [
        'Average',
        'Bar',
        'Days left',
        'Done',
        'Health',
        'Open tasks',
        'Overdue',
        'Percent',
        'Progress',
        'Progress',
        'Project importance',
        'Score',
        'Signed',
        'Total',
        'Week',
      ].sort(),
    );
    // Properties of related pages, by name (the right database's, though ids repeat).
    const tasks = db('Tasks');
    expect(tasks.prop('Project importance').config.expression).toBe(
      'prop("Project").map(current.prop("Importance")).join(", ")',
    );
    expect(db('Projects').prop('Open tasks').config.expression).toBe(
      'prop("Tasks").filter(current.prop("Status") != "Done").map(current.prop("Task name")).join(", ")',
    );
    // A rollup that reads a formula on the other side.
    const accounts = db('Accounts');
    expect(accounts.prop('Balance')).toMatchObject({
      type: 'rollup',
      config: { targetPropertyId: db('Transactions').prop('Signed').id, calculation: 'sum' },
    });
    expect(db('Projects').prop('Completion').config).toMatchObject({
      targetPropertyId: tasks.prop('Done').id,
      calculation: 'percentChecked',
    });
  });

  it('keep sub-items, dependencies, unique ids and currencies', () => {
    const tasks = db('Tasks');
    expect(tasks.snapshot.meta.subItems).toEqual({
      parentId: tasks.prop('Parent item').id,
      childrenId: tasks.prop('Sub-item').id,
    });
    expect(tasks.prop('Parent item').config.limitOne).toBe(true);
    expect(tasks.snapshot.meta.dependencies).toEqual({
      blockedById: tasks.prop('Blocked by').id,
      blockingId: tasks.prop('Blocking').id,
    });
    expect(tasks.prop('Task ID').config.prefix).toBe('TASK');
    expect(tasks.prop('Status').config.options!.map((o) => o.group)).toEqual([
      'todo',
      'inProgress',
      'complete',
    ]);
    // Currencies, Notion's own: rupees, and Canadian dollars.
    const money = db('Transactions');
    expect(money.prop('Amount').config.numberFormat).toBe('rupee');
    expect(money.prop('Fee').config.numberFormat).toBe('canadianDollar');
    expect(formatNumber(12.5, money.prop('Fee').config)).toMatch(/12\.50/);
  });

  it('keep their views', () => {
    const tasks = db('Tasks');
    // "My tasks": whoever is looking, not done.
    const mine = tasks.view('My tasks');
    expect(mine.viewSet).not.toBe(tasks.id);
    expect(mine.filter?.filters).toMatchObject([
      { propertyId: tasks.prop('Assignee').id, operator: 'contains', value: [ME] },
      {
        propertyId: tasks.prop('Status').id,
        operator: 'isNot',
        value: [tasks.option('Status', 'Done')],
      },
    ]);
    expect(tasks.view('Due this week').filter?.filters).toMatchObject([
      { operator: 'isWithin', value: { direction: 'this', unit: 'week' } },
      { propertyId: tasks.prop('Done').id, operator: 'is', value: false },
    ]);
    // Filtering by when pages were made brings the property it needs.
    expect(tasks.view('Added this week').filter?.filters).toMatchObject([
      { propertyId: tasks.prop('Created time').id, operator: 'isWithin' },
    ]);
    expect(tasks.view('Calendar').dateProperty).toBe(tasks.prop('Due').id);
    expect(tasks.view('Workload').chart).toMatchObject({
      type: 'bar',
      x: { propertyId: tasks.prop('Status').id },
      series: { propertyId: tasks.prop('Priority').id },
    });
    expect(tasks.view('Today').filter?.filters).toMatchObject([
      { operator: 'is', value: { kind: 'relative', relative: 'today' } },
    ]);

    const projects = db('Projects');
    expect(projects.view('Timeline')).toMatchObject({
      type: 'timeline',
      dateProperty: projects.prop('Dates').id,
      timelineZoom: 'month',
    });
    expect(projects.view('Board').groupBy?.propertyId).toBe(projects.prop('Status').id);

    const reading = db('Reading list');
    expect(reading.view('Gallery')).toMatchObject({
      cardPreview: { kind: 'property', propertyId: reading.prop('Cover').id },
      cardSize: 'medium',
      fitImage: true,
    });

    const money = db('Transactions');
    const overview = money.view('Overview');
    expect(overview.dashboard?.widgets.map((w) => w.viewId)).toEqual([
      money.view('By category').id,
      money.view('By month').id,
    ]);
    expect(money.view('By category').chart).toMatchObject({
      type: 'donut',
      y: { kind: 'property', propertyId: money.prop('Amount').id, calc: 'sum' },
    });
    expect(money.view('By month').groupBy).toMatchObject({
      propertyId: money.prop('Date').id,
      dateBucket: 'month',
    });
    expect(db('Habit tracker').view('Progress').chart).toMatchObject({ type: 'line' });
    expect(db('Untitled').view('Recent').filter?.filters).toMatchObject([
      { operator: 'isOnOrAfter', value: { kind: 'relative', relative: 'oneWeekAgo' } },
    ]);
  });

  it('keep their templates, with Notion’s default', () => {
    const tasks = db('Tasks');
    const list = templatesOf(tasks.snapshot);
    expect(list.map((t) => t.title)).toEqual(['New task', 'Bug report']);
    expect(tasks.snapshot.meta.defaultTemplateId).toBe(list[0]!.id);
    expect(list[1]!.values[tasks.prop('Priority').id]).toBe(tasks.option('Priority', 'High'));
    expect(list[1]!.values[tasks.prop('Tags').id]).toEqual([tasks.option('Tags', 'Bug')]);
    expect(types(contentJson(docs.get(list[0]!.id)!))).toContain('taskList');
    const meetings = db('Untitled');
    const sync = templatesOf(meetings.snapshot).find((t) => t.title === 'Weekly sync')!;
    const content = types(contentJson(docs.get(sync.id)!));
    expect(content).toEqual(expect.arrayContaining(['heading', 'taskList', 'details', 'callout']));
    // A linked view inside a template (the project's tasks) has its views, and each new
    // project made from it shows them.
    const projects = db('Projects');
    const project = templatesOf(projects.snapshot)[0]!;
    expect(project.title).toBe('New project');
    expect(projects.snapshot.meta.defaultTemplateId).toBe(project.id);
    const linked = contentJson(docs.get(project.id)!).find((n) => n.type === 'linkedDatabase')!;
    expect(linked.attrs?.databaseId).toBe(db('Tasks').id);
    const inside = db('Tasks').snapshot.views.filter((v) => v.viewSet === linked.attrs?.viewSet);
    expect(inside.map((v) => [v.name, v.type])).toEqual([['Tasks', 'table']]);
    // "Project is this page" can't carry over; "not done" does.
    expect(inside[0]!.filter?.filters).toEqual([
      expect.objectContaining({
        propertyId: db('Tasks').prop('Done').id,
        operator: 'is',
        value: false,
      }),
    ]);
  });

  it('keep their pages: columns, a template button, a table, a linked view, notes', () => {
    const planner = pageOf('Weekly planner');
    const content = contentJson(docs.get(planner.id)!);
    const kinds = types(content);
    for (const kind of [
      'columnList',
      'details',
      'table',
      'syncedBlock',
      'blockquote',
      'codeBlock',
      'bookmark',
      'embed',
      'linkedDatabase',
      'pageLink',
      'tableOfContents',
      'callout',
    ])
      expect(kinds, kind).toContain(kind);
    const linked = content.find((n) => n.type === 'linkedDatabase')!;
    expect(linked.attrs?.databaseId).toBe(db('Tasks').id);
    expect(db('Tasks').view('Today').viewSet).toBe(linked.attrs?.viewSet);
    // The untitled page is there, named so.
    expect(pageOf('Untitled').parentId).toBe(planner.id);
    const home = types(contentJson(docs.get(pageOf('Projects & Tasks').id)!));
    // "My tasks" in place; Projects and Tasks, full-page databases, as links.
    expect(home.filter((k) => k === 'linkedDatabase')).toHaveLength(1);
    expect(home.filter((k) => k === 'pageLink')).toHaveLength(2);
  });

  it('work once filled in: progress over related tasks, balances from transactions', () => {
    const resolve = (id: string) => docs.get(id);
    const caches = new Map<string, ComputedCache>();
    const visiting = new Set<string>();
    const snap = (id: string, compute = true): DatabaseSnapshot => {
      const raw = new DatabaseHandle(id, docs.get(id)!).snapshot();
      if (!compute || visiting.has(id)) return raw;
      let cache = caches.get(id);
      if (!cache) caches.set(id, (cache = new ComputedCache()));
      visiting.add(id);
      try {
        return cache.apply(raw, { users: new Map() }, snap, id);
      } finally {
        visiting.delete(id);
      }
    };

    // Projects & Tasks: a project, two tasks from the default template, one done.
    const projects = db('Projects');
    const tasks = db('Tasks');
    const launch = addRow(projects.doc, { actor: null, title: 'Launch' });
    setCell(
      projects.doc,
      launch,
      projects.prop('Importance').id,
      projects.option('Importance', 'High'),
      null,
    );
    const template = tasks.snapshot.meta.defaultTemplateId;
    const a = addRowFromTemplate(tasks.doc, template, { actor: null });
    const b = addRowFromTemplate(tasks.doc, template, { actor: null });
    setCell(tasks.doc, a, 'title', 'Write copy', null);
    setCell(tasks.doc, b, 'title', 'Ship it', null);
    expect(
      readDatabase(tasks.doc).rows.find((r) => r.id === a)!.values[tasks.prop('Status').id],
    ).toBe(tasks.option('Status', 'Not started'));
    setCell(tasks.doc, a, tasks.prop('Status').id, tasks.option('Status', 'Done'), null);
    setCell(tasks.doc, b, tasks.prop('Due').id, { start: '2020-01-01' }, null);
    setRelation(resolve, projects.id, launch, projects.prop('Tasks').id, [a, b], null);

    const project = snap(projects.id).rows.find((r) => r.id === launch)!;
    expect(project.values[projects.prop('Progress').id]).toBe(0.5);
    expect(project.values[projects.prop('Completion').id]).toBe(50);
    expect(project.values[projects.prop('Open tasks').id]).toBe('Ship it');
    const task = (id: string) => snap(tasks.id).rows.find((r) => r.id === id)!;
    expect(task(a).values[tasks.prop('Done').id]).toBe(true);
    expect(task(b).values[tasks.prop('Overdue').id]).toBe('⚠️ Overdue');
    expect(task(b).values[tasks.prop('Project importance').id]).toBe('High');

    // Finance: an account with income and an expense.
    const accounts = db('Accounts');
    const money = db('Transactions');
    const bank = addRow(accounts.doc, { actor: null, title: 'Bank' });
    const pay = addRow(money.doc, { actor: null, title: 'Salary' });
    const rent = addRow(money.doc, { actor: null, title: 'Rent' });
    setCell(money.doc, pay, money.prop('Amount').id, 1000, null);
    setCell(money.doc, pay, money.prop('Type').id, money.option('Type', 'Income'), null);
    setCell(money.doc, rent, money.prop('Amount').id, 300, null);
    setCell(money.doc, rent, money.prop('Type').id, money.option('Type', 'Expense'), null);
    setRelation(resolve, money.id, pay, money.prop('Account').id, [bank], null);
    setRelation(resolve, money.id, rent, money.prop('Account').id, [bank], null);
    const account = snap(accounts.id).rows.find((r) => r.id === bank)!;
    expect(account.values[accounts.prop('Balance').id]).toBe(700);
    expect(account.values[accounts.prop('Total').id]).toBe(700);
    expect(account.values[accounts.prop('Count').id]).toBe(2);
    expect(account.values[accounts.prop('Average').id]).toBe(350);
    expect(account.values[accounts.prop('Health').id]).toBe('🟢');

    // Reading list and habits: the progress bars.
    const reading = db('Reading list');
    const book = addRowFromTemplate(reading.doc, reading.snapshot.meta.defaultTemplateId, {
      actor: null,
    });
    setCell(reading.doc, book, reading.prop('Pages').id, 200, null);
    setCell(reading.doc, book, reading.prop('Pages read').id, 50, null);
    const read = snap(reading.id).rows.find((r) => r.id === book)!;
    expect(read.values[reading.prop('Progress').id]).toBe('●●●○○○○○○○');
    expect(read.values[reading.prop('Percent').id]).toBe(0.25);
    expect(read.values[reading.prop('Type').id]).toBe(reading.option('Type', 'Book'));
    const habits = db('Habit tracker');
    const day = addRow(habits.doc, { actor: null, title: 'Monday' });
    setCell(habits.doc, day, habits.prop('Exercise').id, true, null);
    setCell(habits.doc, day, habits.prop('Read').id, true, null);
    const today = snap(habits.id).rows.find((r) => r.id === day)!;
    expect(today.values[habits.prop('Bar').id]).toBe('●●●○○');

    // None of the formulas has an error once computed.
    for (const id of [projects.id, tasks.id, accounts.id, money.id, reading.id, habits.id]) {
      for (const p of snap(id).properties.filter((x) => x.type === 'formula'))
        expect(p.config.formulaError, `${p.name}`).toBeUndefined();
    }
  });
});
