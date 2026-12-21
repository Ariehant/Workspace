import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import {
  addProperty,
  addRow,
  initDatabase,
  optionsOf,
  readDatabase,
  readRowTasks,
  taskBucket,
  trashRow,
} from './index';

describe('readRowTasks', () => {
  it('reads who each row is assigned to, its first date, status and whether it is done', () => {
    const doc = new Y.Doc();
    initDatabase(doc, { databaseId: 'db' });
    const owner = addProperty(doc, { name: 'Owner', type: 'person' });
    const reviewer = addProperty(doc, { name: 'Reviewer', type: 'person' });
    const due = addProperty(doc, { name: 'Due', type: 'date' });
    const status = addProperty(doc, { name: 'Status', type: 'status' });
    const [, doing, done] = optionsOf(readDatabase(doc).properties.find((p) => p.id === status)!);
    const a = addRow(doc, {
      actor: null,
      title: 'Write spec',
      values: {
        [owner]: ['ada'],
        [reviewer]: ['ada', 'lin'],
        [due]: { start: '2026-12-20T10:00' },
        [status]: doing!.id,
      },
    });
    const b = addRow(doc, {
      actor: null,
      title: 'Ship',
      values: { [owner]: ['lin'], [status]: done!.id },
    });
    addRow(doc, { actor: null, title: 'Nobody', values: {} });
    const gone = addRow(doc, { actor: null, title: 'Gone', values: { [owner]: ['ada'] } });
    trashRow(doc, gone);

    const tasks = readRowTasks(readDatabase(doc));
    expect(tasks).toEqual([
      {
        rowId: a,
        people: [
          { userId: 'ada', propertyId: owner },
          { userId: 'ada', propertyId: reviewer },
          { userId: 'lin', propertyId: reviewer },
        ],
        due: '2026-12-20T10:00',
        dueProperty: due,
        done: false,
        doneProperty: status,
        status: 'In progress',
        statusProperty: status,
      },
      {
        rowId: b,
        people: [{ userId: 'lin', propertyId: owner }],
        due: null,
        dueProperty: null,
        done: true,
        doneProperty: status,
        status: 'Done',
        statusProperty: status,
      },
    ]);
  });

  it('takes a checkbox named Done when there is no status, and skips databases without people', () => {
    const doc = new Y.Doc();
    initDatabase(doc, { databaseId: 'db' });
    expect(readRowTasks(readDatabase(doc))).toEqual([]);
    const who = addProperty(doc, { name: 'Assignee', type: 'person' });
    const check = addProperty(doc, { name: 'Done', type: 'checkbox' });
    addRow(doc, { actor: null, title: 'Tick', values: { [who]: ['ada'], [check]: true } });
    const [task] = readRowTasks(readDatabase(doc));
    expect(task).toMatchObject({ done: true, doneProperty: check, status: null });
  });
});

describe('taskBucket', () => {
  it('groups by the date against today', () => {
    const today = '2026-12-21';
    expect(taskBucket(null, today)).toBe('none');
    expect(taskBucket('2026-12-20', today)).toBe('overdue');
    expect(taskBucket('2026-12-21T18:00', today)).toBe('today');
    expect(taskBucket('2026-12-27', today)).toBe('week');
    expect(taskBucket('2026-12-28', today)).toBe('later');
    // Across a month and a year.
    expect(taskBucket('2027-01-02', '2026-12-30')).toBe('week');
  });
});
