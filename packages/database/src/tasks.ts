/**
 * My tasks: the rows a person is assigned in any database (a Person property includes
 * them), with what the list shows: the first date, whether it's done, the status. Read once
 * per database change into a small index (SQLite on the desktop, Postgres on a server), so
 * the list never loads a database.
 */
import { isDateValue, isTicked, optionsOf } from './properties';
import type { DatabaseSnapshot, Property } from './schema';

export interface RowTask {
  rowId: string;
  /** Who it's assigned to, and through which Person property. */
  people: { userId: string; propertyId: string }[];
  /** The start of its first date (YYYY-MM-DD or YYYY-MM-DDTHH:MM), if any. */
  due: string | null;
  dueProperty: string | null;
  /** Done: its status is in Complete, or a checkbox named like "Done" is ticked. */
  done: boolean;
  doneProperty: string | null;
  /** Its status (or select) option's name, and which property that is. */
  status: string | null;
  statusProperty: string | null;
}

const DONE_NAME = /^(done|complete|completed|finished|closed)$/i;

/** The property that says whether a row is done: a status, else a checkbox named so. */
function doneProperty(properties: readonly Property[]): Property | undefined {
  return (
    properties.find((p) => p.type === 'status') ??
    properties.find((p) => p.type === 'checkbox' && DONE_NAME.test(p.name.trim()))
  );
}

export function readRowTasks(snapshot: DatabaseSnapshot): RowTask[] {
  const people = snapshot.properties.filter((p) => p.type === 'person');
  if (people.length === 0) return [];
  const date = snapshot.properties.find((p) => p.type === 'date');
  const done = doneProperty(snapshot.properties);
  const status =
    snapshot.properties.find((p) => p.type === 'status') ??
    snapshot.properties.find((p) => p.type === 'select' && /status|stage/i.test(p.name));
  const tasks: RowTask[] = [];
  for (const row of snapshot.rows) {
    if (row.trashedAt !== null || row.isTemplate) continue;
    const assigned: RowTask['people'] = [];
    const seen = new Set<string>();
    for (const p of people) {
      const value = row.values[p.id];
      if (!Array.isArray(value)) continue;
      for (const userId of value) {
        if (typeof userId !== 'string' || seen.has(`${userId}/${p.id}`)) continue;
        seen.add(`${userId}/${p.id}`);
        assigned.push({ userId, propertyId: p.id });
      }
    }
    if (assigned.length === 0) continue;
    const dateValue = date ? row.values[date.id] : undefined;
    const due = isDateValue(dateValue) && dateValue.start ? dateValue.start : null;
    const statusValue = status ? row.values[status.id] : undefined;
    const option = status ? optionsOf(status).find((o) => o.id === statusValue) : undefined;
    tasks.push({
      rowId: row.id,
      people: assigned,
      due,
      dueProperty: due ? date!.id : null,
      done: done ? isTicked(done, row.values[done.id]) : false,
      doneProperty: done?.id ?? null,
      status: option?.name ?? null,
      statusProperty: option ? status!.id : null,
    });
  }
  return tasks;
}

/** Where a task falls in My tasks, by its date (local wall-clock, `today` YYYY-MM-DD). */
export type TaskBucket = 'overdue' | 'today' | 'week' | 'later' | 'none';

export function taskBucket(due: string | null, today: string): TaskBucket {
  if (!due) return 'none';
  const day = due.slice(0, 10);
  if (day < today) return 'overdue';
  if (day === today) return 'today';
  const end = new Date(`${today}T00:00:00Z`);
  end.setUTCDate(end.getUTCDate() + 7);
  return day < end.toISOString().slice(0, 10) ? 'week' : 'later';
}

export const TASK_BUCKETS: { bucket: TaskBucket; label: string }[] = [
  { bucket: 'overdue', label: 'Overdue' },
  { bucket: 'today', label: 'Today' },
  { bucket: 'week', label: 'Next 7 days' },
  { bucket: 'later', label: 'Later' },
  { bucket: 'none', label: 'No date' },
];
