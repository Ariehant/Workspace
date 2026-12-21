/**
 * Row and field rules of a database (who sees which rows and properties), and what the
 * database looks like to someone they restrict. The server keeps the rules (never in the
 * doc) and enforces them: a restricted person's devices, API calls, search and exports only
 * ever get the projection made here.
 *
 * - `rows`: restricted people see only the rows where one of these properties includes
 *   them (a Person or Created by property, or `ROW_CREATOR` for who made the row). Empty:
 *   every row.
 * - `hidden`: properties restricted people don't see. Formulas and rollups that read one
 *   are hidden too, and views lose their filters, sorts and groups on them (or they'd tell).
 * - `exempt`: people (`user:<id>`) and groups (`group:<id>`) the rules don't apply to.
 *   People who may edit the database (Edit or Full access) aren't restricted either.
 */
import { parse, propRefs } from './formula/parser';
import {
  TITLE_PROPERTY_ID,
  type DashboardWidget,
  type DatabaseMeta,
  type DatabaseSnapshot,
  type Filter,
  type FilterGroup,
  type GroupBy,
  type Property,
  type Row,
  type View,
} from './schema';

/** In `DatabaseRules.rows`: who made the row (whether or not a Created by property shows it). */
export const ROW_CREATOR = '@creator';

export interface DatabaseRules {
  rows: string[];
  hidden: string[];
  exempt: string[];
}

export const NO_RULES: DatabaseRules = { rows: [], hidden: [], exempt: [] };

/** Do these rules restrict anything? */
export const hasRules = (rules: DatabaseRules | null | undefined): rules is DatabaseRules =>
  !!rules && (rules.rows.length > 0 || rules.hidden.length > 0);

/** Rules from untrusted JSON (a request body), or a reason they're not valid. */
export function parseRules(raw: unknown): DatabaseRules | string {
  if (!raw || typeof raw !== 'object') return 'Expected an object';
  const r = raw as Record<string, unknown>;
  const list = (key: string, pattern: RegExp): string[] | string => {
    const value = r[key] ?? [];
    if (!Array.isArray(value) || value.length > 500) return `${key}: expected a list`;
    for (const item of value) {
      if (typeof item !== 'string' || !pattern.test(item)) return `${key}: invalid entry`;
    }
    return [...new Set(value as string[])];
  };
  const id = /^[@\w-]{1,100}$/;
  const rows = list('rows', id);
  if (typeof rows === 'string') return rows;
  const hidden = list('hidden', id);
  if (typeof hidden === 'string') return hidden;
  if (hidden.includes(TITLE_PROPERTY_ID)) return 'hidden: the title can’t be hidden';
  const exempt = list('exempt', /^(user|group):[\w-]{1,100}$/);
  if (typeof exempt === 'string') return exempt;
  return { rows, hidden, exempt };
}

/** Rules that still make sense for these properties (deleted or retyped ones dropped). */
export function cleanRules(rules: DatabaseRules, properties: readonly Property[]): DatabaseRules {
  const byId = new Map(properties.map((p) => [p.id, p]));
  return {
    rows: rules.rows.filter((id) => {
      if (id === ROW_CREATOR) return true;
      const type = byId.get(id)?.type;
      return type === 'person' || type === 'createdBy';
    }),
    hidden: rules.hidden.filter((id) => byId.has(id) && id !== TITLE_PROPERTY_ID),
    exempt: rules.exempt,
  };
}

/** The people a row is "theirs" for, under the rows rule (empty when there's none). */
export function rowPeople(
  row: Pick<Row, 'createdBy' | 'values'>,
  rules: DatabaseRules,
  properties: readonly Property[],
): string[] {
  const people = new Set<string>();
  for (const id of rules.rows) {
    const type = id === ROW_CREATOR ? 'createdBy' : properties.find((p) => p.id === id)?.type;
    if (type === 'createdBy') {
      if (row.createdBy) people.add(row.createdBy);
    } else if (type === 'person') {
      const value = row.values[id];
      if (Array.isArray(value)) for (const v of value) if (typeof v === 'string') people.add(v);
    }
  }
  return [...people];
}

/** May `userId`, restricted by `rules`, see this row? */
export function rowVisible(
  row: Pick<Row, 'createdBy' | 'values'>,
  rules: DatabaseRules,
  properties: readonly Property[],
  userId: string,
): boolean {
  if (rules.rows.length === 0) return true;
  return rowPeople(row, rules, properties).includes(userId);
}

/**
 * The properties restricted people don't see: the hidden ones, and formulas and rollups
 * that read them (directly or through another formula). The title is always seen.
 */
export function hiddenProperties(
  properties: readonly Property[],
  rules: DatabaseRules,
): Set<string> {
  const hidden = new Set(rules.hidden.filter((id) => id !== TITLE_PROPERTY_ID));
  if (hidden.size === 0) return hidden;
  const byName = new Map<string, Property>();
  for (const p of properties) if (!byName.has(p.name)) byName.set(p.name, p);
  const reads = new Map<string, string[]>();
  for (const p of properties) {
    if (p.type === 'rollup') reads.set(p.id, p.config.relationId ? [p.config.relationId] : []);
    if (p.type !== 'formula') continue;
    try {
      const source = p.config.expression ?? '';
      reads.set(
        p.id,
        source.trim()
          ? propRefs(parse(source)).flatMap((r) => {
              const target = byName.get(r.name);
              return target ? [target.id] : [];
            })
          : [],
      );
    } catch {
      // Doesn't parse: it reads nothing (and shows only an error).
      reads.set(p.id, []);
    }
  }
  for (let changed = true; changed;) {
    changed = false;
    for (const [id, inputs] of reads) {
      if (!hidden.has(id) && inputs.some((input) => hidden.has(input))) {
        hidden.add(id);
        changed = true;
      }
    }
  }
  hidden.delete(TITLE_PROPERTY_ID);
  return hidden;
}

// --- Views and settings, without what they'd tell about hidden properties ------------------

function cleanFilter<T extends Filter>(filter: T, hidden: Set<string>): T | null {
  if (filter.type === 'rule') return hidden.has(filter.propertyId) ? null : filter;
  const filters = filter.filters.flatMap((f) => {
    const kept = cleanFilter(f, hidden);
    return kept ? [kept] : [];
  });
  return { ...filter, filters };
}

const keepGroup = (g: GroupBy | null | undefined, hidden: Set<string>) =>
  g && hidden.has(g.propertyId) ? null : (g ?? null);

/** One stored view field, without references to hidden properties. */
export function cleanViewField(key: string, value: unknown, hidden: Set<string>): unknown {
  if (hidden.size === 0 || value === null || value === undefined) return value;
  const id = (x: unknown) => (typeof x === 'string' && hidden.has(x) ? null : x);
  switch (key) {
    case 'properties':
      return Array.isArray(value)
        ? value.filter((p: { id?: unknown }) => !(typeof p?.id === 'string' && hidden.has(p.id)))
        : value;
    case 'sorts':
      return Array.isArray(value)
        ? value.filter((s: { propertyId?: unknown }) => id(s?.propertyId) !== null)
        : value;
    case 'filter':
      return cleanFilter(value as FilterGroup, hidden);
    case 'groupBy':
    case 'subGroupBy':
      return keepGroup(value as GroupBy, hidden);
    case 'calculations':
      return Object.fromEntries(
        Object.entries(value as Record<string, unknown>).filter(([k]) => !hidden.has(k)),
      );
    case 'cardPreview': {
      const preview = value as { kind?: string; propertyId?: string };
      return preview.kind === 'property' && id(preview.propertyId) === null
        ? { kind: 'none' }
        : value;
    }
    case 'dateProperty':
    case 'endDateProperty':
      return id(value);
    case 'chart':
      return cleanChart(value as View['chart'], hidden);
    case 'form': {
      const form = value as View['form'];
      return {
        ...form,
        questions: (form.questions ?? []).filter((q) => !hidden.has(q.propertyId)),
      };
    }
    case 'dashboard': {
      const dashboard = value as View['dashboard'];
      return {
        ...dashboard,
        widgets: (dashboard.widgets ?? []).flatMap((w): DashboardWidget[] => {
          if (w.number?.propertyId && hidden.has(w.number.propertyId)) return [];
          if (w.chart) return [{ ...w, chart: cleanChart(w.chart, hidden) }];
          return [w];
        }),
      };
    }
    default:
      return value;
  }
}

function cleanChart(chart: View['chart'], hidden: Set<string>): View['chart'] {
  if (!chart || typeof chart !== 'object') return chart;
  const y =
    chart.y?.kind === 'property' && hidden.has(chart.y.propertyId)
      ? { kind: 'count' as const }
      : chart.y;
  return { ...chart, x: keepGroup(chart.x, hidden), series: keepGroup(chart.series, hidden), y };
}

/** One stored setting (`meta`), without references to hidden properties. */
export function cleanMetaField(key: string, value: unknown, hidden: Set<string>): unknown {
  if (hidden.size === 0 || value === null || value === undefined) return value;
  switch (key) {
    case 'subItems': {
      const pair = value as NonNullable<DatabaseMeta['subItems']>;
      return hidden.has(pair.parentId) || hidden.has(pair.childrenId) ? null : value;
    }
    case 'dependencies': {
      const pair = value as NonNullable<DatabaseMeta['dependencies']>;
      return hidden.has(pair.blockedById) || hidden.has(pair.blockingId) ? null : value;
    }
    case 'layout': {
      const layout = value as NonNullable<DatabaseMeta['layout']>;
      return {
        ...layout,
        pinned: (layout.pinned ?? []).filter((id) => !hidden.has(id)),
        relationSections: (layout.relationSections ?? []).filter((id) => !hidden.has(id)),
      };
    }
    default:
      return value;
  }
}

const VIEW_FIELDS = [
  'properties',
  'sorts',
  'filter',
  'groupBy',
  'subGroupBy',
  'calculations',
  'cardPreview',
  'dateProperty',
  'endDateProperty',
  'chart',
  'form',
  'dashboard',
] as const;

/**
 * The database as `userId`, restricted by `rules`, sees it: their rows only, without the
 * hidden properties (or their values), views and settings cleaned. For the API, search and
 * exports; sync sends the same thing as a doc (see `writeProjection`).
 */
export function projectSnapshot(
  snapshot: DatabaseSnapshot,
  rules: DatabaseRules,
  userId: string,
): DatabaseSnapshot {
  const hidden = hiddenProperties(snapshot.properties, rules);
  const strip = (record: Readonly<Record<string, unknown>> | undefined) =>
    record && Object.fromEntries(Object.entries(record).filter(([key]) => !hidden.has(key)));
  const views = snapshot.views.map((view) => {
    const clean = { ...view } as Record<string, unknown>;
    for (const key of VIEW_FIELDS) clean[key] = cleanViewField(key, view[key], hidden);
    return clean as unknown as View;
  });
  const meta = { ...snapshot.meta } as Record<string, unknown>;
  for (const key of ['subItems', 'dependencies', 'layout']) {
    meta[key] = cleanMetaField(key, meta[key], hidden);
  }
  return {
    ...snapshot,
    properties: snapshot.properties.filter((p) => !hidden.has(p.id)),
    views,
    rows: snapshot.rows
      .filter((row) => rowVisible(row, rules, snapshot.properties, userId))
      .map((row) => ({
        ...row,
        values: strip(row.values) ?? {},
        ...(row.rich && { rich: strip(row.rich) }),
      })),
    meta: meta as unknown as DatabaseMeta,
  };
}
