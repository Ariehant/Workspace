import { describe, expect, it } from 'vitest';
import { groupTasks, localDay } from './my-tasks-view';
import type { MyTask } from './platform';

const task = (title: string, due: string | null): MyTask => ({
  rowId: title,
  title,
  icon: null,
  databaseId: 'db',
  databaseTitle: 'Tasks',
  due,
  done: false,
  status: null,
});

describe('My tasks', () => {
  it('groups by date, in order, leaving empty groups out', () => {
    const groups = groupTasks(
      [
        task('Late', '2026-12-19'),
        task('Now', '2026-12-21T09:00'),
        task('Soon', '2026-12-24'),
        task('Someday', null),
        task('Also late', '2026-12-20'),
      ],
      '2026-12-21',
    );
    expect(groups.map((g) => [g.label, g.tasks.map((t) => t.title)])).toEqual([
      ['Overdue', ['Late', 'Also late']],
      ['Today', ['Now']],
      ['Next 7 days', ['Soon']],
      ['No date', ['Someday']],
    ]);
  });

  it('takes today in local time', () => {
    expect(localDay(new Date(2026, 0, 5, 23, 59))).toBe('2026-01-05');
  });
});
