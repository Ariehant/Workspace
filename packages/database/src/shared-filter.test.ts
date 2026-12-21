import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import {
  addProperty,
  addRow,
  addView,
  initDatabase,
  newSharedCondition,
  optionsOf,
  readDatabase,
  sharedChoices,
  sharedFilter,
  updateView,
  type SharedCondition,
} from './index';

/** A tasks database (Assignee, Status, Due) and an issues one (assignee, Done, Due date). */
function databases() {
  const tasks = new Y.Doc();
  initDatabase(tasks, { databaseId: 'tasks' });
  const assignee = addProperty(tasks, { name: 'Assignee', type: 'person' });
  const status = addProperty(tasks, { name: 'Status', type: 'status' });
  const due = addProperty(tasks, { name: 'Due', type: 'date' });
  const [todo, , complete] = optionsOf(
    readDatabase(tasks).properties.find((p) => p.id === status)!,
  );
  addRow(tasks, {
    actor: null,
    title: 'Write spec',
    values: { [assignee]: ['ada'], [status]: todo!.id, [due]: { start: '2026-12-22' } },
  });
  addRow(tasks, {
    actor: null,
    title: 'Ship it',
    values: { [assignee]: ['ada'], [status]: complete!.id, [due]: { start: '2026-12-21' } },
  });
  addRow(tasks, {
    actor: null,
    title: 'Plan offsite',
    values: { [assignee]: ['lin'], [status]: todo!.id, [due]: { start: '2027-02-01' } },
  });

  const issues = new Y.Doc();
  initDatabase(issues, { databaseId: 'issues' });
  const who = addProperty(issues, { name: ' assignee ', type: 'person' });
  const done = addProperty(issues, { name: 'Status', type: 'checkbox' });
  addRow(issues, { actor: null, title: 'Crash on save', values: { [who]: ['ada'] } });
  addRow(issues, {
    actor: null,
    title: 'Typo in spec',
    values: { [who]: ['ada'], [done]: true },
  });
  addRow(issues, { actor: null, title: 'Slow search', values: { [who]: ['lin'] } });
  return { tasks: readDatabase(tasks), issues: readDatabase(issues) };
}

const now = new Date(2026, 11, 21, 9);
const ctx = { users: new Map<string, string>(), me: 'ada' };
const titles = (db: ReturnType<typeof databases>['tasks'], conditions: SharedCondition[]) => {
  const { test, missing } = sharedFilter(conditions, db.properties, ctx, now);
  return { rows: db.rows.filter(test).map((r) => r.title), missing };
};

describe('a dashboard shared filter', () => {
  it('matches each database’s properties by name and type', () => {
    const { tasks, issues } = databases();
    const conditions: SharedCondition[] = [
      { kind: 'assignedToMe', property: 'Assignee' },
      { kind: 'notDone', property: 'Status' },
    ];
    expect(titles(tasks, conditions)).toEqual({ rows: ['Write spec'], missing: [] });
    expect(titles(issues, conditions)).toEqual({ rows: ['Crash on save'], missing: [] });
  });

  it('says which properties a database lacks, and leaves those conditions out', () => {
    const { tasks, issues } = databases();
    const conditions: SharedCondition[] = [
      { kind: 'assignedToMe', property: 'Assignee' },
      { kind: 'dueWithin', property: 'Due', days: 7 },
    ];
    expect(titles(tasks, conditions)).toEqual({ rows: ['Write spec', 'Ship it'], missing: [] });
    expect(titles(issues, conditions)).toEqual({
      rows: ['Crash on save', 'Typo in spec'],
      missing: ['Due'],
    });
    // A property of the right name but another type doesn't count.
    expect(titles(tasks, [{ kind: 'dueWithin', property: 'Status', days: 7 }]).missing).toEqual([
      'Status',
    ]);
  });

  it('filters titles by text, and offers the property names every database has', () => {
    const { tasks, issues } = databases();
    expect(titles(issues, [{ kind: 'text', text: 'SPEC' }]).rows).toEqual(['Typo in spec']);
    expect(titles(tasks, [{ kind: 'text', text: '  ' }]).rows).toHaveLength(3);
    const both = [tasks.properties, issues.properties];
    expect(sharedChoices('assignedToMe', both)).toEqual(['Assignee']);
    expect(sharedChoices('notDone', both)).toEqual(['Status']);
    expect(newSharedCondition('dueWithin', both)).toEqual({
      kind: 'dueWithin',
      property: 'Due',
      days: 7,
    });
    expect(newSharedCondition('dueWithin', [issues.properties])).toBeNull();
  });

  it('is kept with the dashboard view, with widgets of other databases', () => {
    const doc = new Y.Doc();
    initDatabase(doc, { databaseId: 'db' });
    const id = addView(doc, { viewSet: 'db', name: 'Overview', type: 'dashboard' });
    const view = readDatabase(doc).views.find((v) => v.id === id)!;
    const shared: SharedCondition[] = [
      { kind: 'assignedToMe', property: 'Assignee' },
      { kind: 'nonsense', property: 'x' } as unknown as SharedCondition,
    ];
    updateView(doc, id, {
      dashboard: {
        shared,
        widgets: [{ ...view.dashboard.widgets[0]!, databaseId: 'issues' }],
      },
    });
    const saved = readDatabase(doc).views.find((v) => v.id === id)!.dashboard;
    expect(saved.shared).toEqual([{ kind: 'assignedToMe', property: 'Assignee' }]);
    expect(saved.widgets[0]!.databaseId).toBe('issues');
  });
});
