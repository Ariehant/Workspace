/**
 * A dashboard's shared filter: a few conditions above every widget, each matched in a
 * widget's own database by property name and type (so one "Assignee is me" works over
 * tasks and issues alike). A widget whose database has no such property says so instead
 * of silently showing everything. Pure.
 */
import { cellValue, isDateValue, isTicked } from './properties';
import type { DisplayContext, Property, PropertyType, Row } from './schema';

/** One condition of a dashboard's shared filter. */
export type SharedCondition =
  /** A Person (or Created by) property of this name includes whoever is looking. */
  | { kind: 'assignedToMe'; property: string }
  /** A Status (not in Complete) or a checkbox (unticked) of this name. */
  | { kind: 'notDone'; property: string }
  /** A Date property of this name starts within the next `days` days (overdue included). */
  | { kind: 'dueWithin'; property: string; days: number }
  /** The title contains this text. */
  | { kind: 'text'; text: string };

export type SharedKind = SharedCondition['kind'];

/** The property types each condition can be matched with. */
export const SHARED_TYPES: Record<Exclude<SharedKind, 'text'>, readonly PropertyType[]> = {
  assignedToMe: ['person', 'createdBy'],
  notDone: ['status', 'checkbox'],
  dueWithin: ['date'],
};

export const SHARED_LABELS: Record<SharedKind, string> = {
  assignedToMe: 'Assigned to me',
  notDone: 'Not done',
  dueWithin: 'Due soon',
  text: 'Title contains',
};

const key = (name: string) => name.trim().toLowerCase();

/** The local day `days` after `now`, as YYYY-MM-DD (date values are wall-clock). */
function localDay(now: Date, days: number): string {
  const d = new Date(now.getFullYear(), now.getMonth(), now.getDate() + days);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/** The property a condition means in these properties (by name, then type), if any. */
export function sharedProperty(
  condition: SharedCondition,
  properties: readonly Property[],
): Property | undefined {
  if (condition.kind === 'text') return undefined;
  const types = SHARED_TYPES[condition.kind];
  const name = key(condition.property);
  return properties.find((p) => types.includes(p.type) && key(p.name) === name);
}

/** Property names a condition could use, from several databases (first seen first). */
export function sharedChoices(
  kind: Exclude<SharedKind, 'text'>,
  databases: readonly (readonly Property[])[],
): string[] {
  const names = new Map<string, string>();
  for (const properties of databases) {
    for (const p of properties) {
      if (SHARED_TYPES[kind].includes(p.type) && !names.has(key(p.name))) {
        names.set(key(p.name), p.name.trim());
      }
    }
  }
  return [...names.values()];
}

/** A sensible first condition of `kind` for these properties (null: none fits). */
export function newSharedCondition(
  kind: SharedKind,
  databases: readonly (readonly Property[])[],
): SharedCondition | null {
  if (kind === 'text') return { kind, text: '' };
  const name = sharedChoices(kind, databases)[0];
  if (name === undefined) return null;
  return kind === 'dueWithin' ? { kind, property: name, days: 7 } : { kind, property: name };
}

export interface SharedFilterResult {
  /** Whether a row passes the conditions this database has. */
  test(row: Row): boolean;
  /** Names of the properties this database lacks (those conditions are not applied). */
  missing: string[];
}

/** The shared filter for one database's properties. */
export function sharedFilter(
  conditions: readonly SharedCondition[] | undefined,
  properties: readonly Property[],
  ctx: DisplayContext,
  now = new Date(),
): SharedFilterResult {
  const tests: ((row: Row) => boolean)[] = [];
  const missing: string[] = [];
  for (const condition of conditions ?? []) {
    if (condition.kind === 'text') {
      const text = condition.text.trim().toLowerCase();
      if (text) tests.push((row) => row.title.toLowerCase().includes(text));
      continue;
    }
    const property = sharedProperty(condition, properties);
    if (!property) {
      if (!missing.includes(condition.property)) missing.push(condition.property);
      continue;
    }
    if (condition.kind === 'assignedToMe') {
      const me = ctx.me;
      tests.push((row) => {
        if (!me) return false;
        const value = cellValue(row, property);
        return Array.isArray(value) ? value.includes(me) : value === me;
      });
    } else if (condition.kind === 'notDone') {
      tests.push((row) => !isTicked(property, row.values[property.id]));
    } else {
      const last = localDay(now, Math.max(0, Math.floor(condition.days)));
      tests.push((row) => {
        const value = row.values[property.id];
        return isDateValue(value) && !!value.start && value.start.slice(0, 10) <= last;
      });
    }
  }
  return { test: (row) => tests.every((t) => t(row)), missing };
}
