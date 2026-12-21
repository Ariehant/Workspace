/**
 * Notion's database views (`GET /views/{id}`) → ours: the type, filter, sorts, grouping,
 * which properties show (in order, with widths), and each type's own settings (gallery and
 * board cards, calendar and timeline dates, charts, dashboards). What doesn't map is left at
 * our default, with a line in the report.
 */
import { newId } from '@workspace/core';
import {
  DEFAULT_VIEW_CONFIG,
  ME,
  effectiveType,
  type ChartConfig,
  type DateBucket,
  type DateRangeTarget,
  type DateTarget,
  type Filter,
  type FilterGroup,
  type FilterRule,
  type GroupBy,
  type Property,
  type PropertyType,
  type Sort,
  type TimelineZoom,
  type ViewConfig,
  type ViewProperty,
  type ViewType,
} from '@workspace/database';
import type { ImportIssueKind } from '../report';

export interface NotionView {
  object: 'view';
  id: string;
  name?: string;
  type: string;
  data_source_id?: string | null;
  filter?: Record<string, unknown> | null;
  sorts?: Record<string, unknown>[] | null;
  configuration?: Record<string, unknown> | null;
  dashboard_view_id?: string;
}

export interface ViewContext {
  /** Our property for a Notion property id (or name), in the view's data source. */
  property(key: string): Property | null;
  /** Our user id for a Notion user. */
  userOf(id: string): string | null;
  /** A page's title, for a relation filter on it (null: not known, or a template's own page). */
  pageTitle?(id: string): string | null;
  /** A line in the report (of a kind: views, unless said). */
  warn(message: string, kind?: ImportIssueKind): void;
  /** Where the view is, for the report. */
  where: string;
}

export interface ConvertedView {
  name: string;
  type: ViewType;
  config: Partial<ViewConfig>;
}

const TYPES: Record<string, ViewType> = {
  table: 'table',
  board: 'board',
  list: 'list',
  gallery: 'gallery',
  calendar: 'calendar',
  timeline: 'timeline',
  chart: 'chart',
  dashboard: 'dashboard',
};

const str = (v: unknown): string | null => (typeof v === 'string' && v ? v : null);
const obj = (v: unknown): Record<string, unknown> =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};

// --- Filters ---------------------------------------------------------------------------

const TEXT_OPS: Record<string, string> = {
  equals: 'is',
  does_not_equal: 'isNot',
  contains: 'contains',
  does_not_contain: 'doesNotContain',
  starts_with: 'startsWith',
  ends_with: 'endsWith',
};
const NUMBER_OPS: Record<string, string> = {
  equals: 'eq',
  does_not_equal: 'neq',
  greater_than: 'gt',
  less_than: 'lt',
  greater_than_or_equal_to: 'gte',
  less_than_or_equal_to: 'lte',
};
const DATE_OPS: Record<string, string> = {
  equals: 'is',
  before: 'isBefore',
  after: 'isAfter',
  on_or_before: 'isOnOrBefore',
  on_or_after: 'isOnOrAfter',
};
/** Notion's "past week" and the like → "is within". */
const DATE_RANGES: Record<string, DateRangeTarget> = {
  past_week: { direction: 'past', amount: 1, unit: 'week' },
  past_month: { direction: 'past', amount: 1, unit: 'month' },
  past_year: { direction: 'past', amount: 1, unit: 'year' },
  next_week: { direction: 'next', amount: 1, unit: 'week' },
  next_month: { direction: 'next', amount: 1, unit: 'month' },
  next_year: { direction: 'next', amount: 1, unit: 'year' },
  this_week: { direction: 'this', amount: 1, unit: 'week' },
  this_month: { direction: 'this', amount: 1, unit: 'month' },
  this_year: { direction: 'this', amount: 1, unit: 'year' },
};
const RELATIVE_DAYS: Record<string, Extract<DateTarget, { kind: 'relative' }>['relative']> = {
  today: 'today',
  tomorrow: 'tomorrow',
  yesterday: 'yesterday',
  one_week_ago: 'oneWeekAgo',
  one_week_from_now: 'oneWeekFromNow',
  one_month_ago: 'oneMonthAgo',
  one_month_from_now: 'oneMonthFromNow',
};

const rule = (propertyId: string, operator: string, value?: unknown): FilterRule => ({
  type: 'rule',
  id: newId(),
  propertyId,
  operator,
  ...(value !== undefined ? { value } : {}),
});

/** A date condition's value: a day, or one relative to today. */
function dateTarget(v: unknown): DateTarget | null {
  const s = str(v);
  if (s && RELATIVE_DAYS[s]) return { kind: 'relative', relative: RELATIVE_DAYS[s] };
  if (s && /^\d{4}-\d{2}-\d{2}/.test(s)) return { kind: 'exact', date: s.slice(0, 10) };
  const o = obj(v);
  if (o.type === 'relative' || o.type === 'relative_date') return dateTarget(o.value ?? o.relative);
  if (o.type === 'exact') return dateTarget(o.value ?? o.date);
  return null;
}

/** One Notion condition (`{ op: value }`) on our property → a rule, or null (it didn't map). */
/** A formula filter names its result's kind (`formula: { number: … }`), which we may not know yet. */
const RESULT_KINDS: Record<string, PropertyType> = {
  number: 'number',
  checkbox: 'checkbox',
  date: 'date',
  string: 'text',
};

function conditionRule(
  property: Property,
  raw: Record<string, unknown>,
  ctx: ViewContext,
  kind?: PropertyType,
): FilterRule | null | false {
  const [op, value] = Object.entries(raw)[0] ?? [];
  if (!op) return null;
  if (op === 'is_empty') return rule(property.id, 'isEmpty');
  if (op === 'is_not_empty') return rule(property.id, 'isNotEmpty');
  const type = kind ?? effectiveType(property);
  switch (type) {
    case 'title':
    case 'text':
    case 'url':
    case 'email':
    case 'phone':
      return TEXT_OPS[op] && typeof value === 'string'
        ? rule(property.id, TEXT_OPS[op], value)
        : null;
    case 'number':
    case 'uniqueId':
      return NUMBER_OPS[op] && typeof value === 'number'
        ? rule(property.id, NUMBER_OPS[op], value)
        : null;
    case 'checkbox':
      if (typeof value !== 'boolean') return null;
      return op === 'equals'
        ? rule(property.id, 'is', value)
        : op === 'does_not_equal'
          ? rule(property.id, 'is', !value)
          : null;
    case 'select':
    case 'status':
    case 'multiSelect': {
      const option = (property.config.options ?? []).find(
        (o) => o.name === value || o.id === value,
      );
      if (!option) return null;
      const multi = type === 'multiSelect';
      const ops: Record<string, string> = multi
        ? { contains: 'contains', does_not_contain: 'doesNotContain' }
        : { equals: 'is', does_not_equal: 'isNot' };
      return ops[op] ? rule(property.id, ops[op], [option.id]) : null;
    }
    case 'person':
    case 'createdBy':
    case 'lastEditedBy': {
      // "me" stays "me": whoever is looking (a "My tasks" view).
      const user = value === 'me' ? ME : typeof value === 'string' ? ctx.userOf(value) : null;
      if (!user) return null;
      return op === 'contains'
        ? rule(property.id, 'contains', [user])
        : op === 'does_not_contain'
          ? rule(property.id, 'doesNotContain', [user])
          : null;
    }
    case 'relation': {
      // Ours matches the linked pages' titles; Notion's names the page.
      const title = typeof value === 'string' ? ctx.pageTitle?.(value) : null;
      if (!title) {
        ctx.warn(
          `A filter on “${property.name}” in “${ctx.where}” names a page that didn't come across, or the template's own page, so it was left out: set it on each new page`,
        );
        return false;
      }
      return op === 'contains'
        ? rule(property.id, 'contains', title)
        : op === 'does_not_contain'
          ? rule(property.id, 'doesNotContain', title)
          : null;
    }
    case 'date':
    case 'createdTime':
    case 'lastEditedTime': {
      if (DATE_RANGES[op]) return rule(property.id, 'isWithin', DATE_RANGES[op]);
      const target = DATE_OPS[op] ? dateTarget(value) : null;
      return target ? rule(property.id, DATE_OPS[op]!, target) : null;
    }
    default:
      return null;
  }
}

/** A Notion property or timestamp filter → a rule (null: it didn't map, and was noted). */
function leafRule(raw: Record<string, unknown>, ctx: ViewContext): FilterRule | null {
  const key = str(raw.property) ?? str(raw.timestamp);
  const property = key ? ctx.property(key) : null;
  if (!property) {
    ctx.warn(
      `A filter in “${ctx.where}” is on a property that didn't come across, so it was left out`,
    );
    return null;
  }
  // The condition sits under its type's key (`select`, `formula`: { `number`: … }, …).
  let condition: Record<string, unknown> | null = null;
  let kind: PropertyType | undefined;
  for (const [k, v] of Object.entries(raw)) {
    if (k === 'property' || k === 'timestamp' || k === 'type') continue;
    condition = obj(v);
    if (k === 'formula' || k === 'rollup') {
      const [innerKey, inner] = Object.entries(condition)[0] ?? [];
      if (k === 'formula' && innerKey) kind = RESULT_KINDS[innerKey];
      condition = obj(inner);
    }
    break;
  }
  const made = condition ? conditionRule(property, condition, ctx, kind) : null;
  // false: it didn't map, and conditionRule said why.
  if (made === false) return null;
  if (!made) {
    ctx.warn(
      `A filter on “${property.name}” in “${ctx.where}” couldn't be made here, so it was left out`,
    );
  }
  return made;
}

/** Notion's filter (compound `and`/`or`, two deep) → our filter group. */
export function convertFilter(
  raw: Record<string, unknown> | null | undefined,
  ctx: ViewContext,
): FilterGroup | null {
  if (!raw || Object.keys(raw).length === 0) return null;
  const node = (f: Record<string, unknown>): Filter | null => {
    const list = Array.isArray(f.and) ? f.and : Array.isArray(f.or) ? f.or : null;
    if (list) {
      const filters = list.map((x) => node(obj(x))).filter((x): x is Filter => x !== null);
      return filters.length
        ? { type: 'group', id: newId(), conjunction: Array.isArray(f.and) ? 'and' : 'or', filters }
        : null;
    }
    return leafRule(f, ctx);
  };
  const top = node(raw);
  if (!top) return null;
  return top.type === 'group'
    ? top
    : { type: 'group', id: newId(), conjunction: 'and', filters: [top] };
}

// --- Sorts, grouping, properties -------------------------------------------------------

export function convertSorts(
  raw: Record<string, unknown>[] | null | undefined,
  ctx: ViewContext,
): Sort[] {
  const sorts: Sort[] = [];
  for (const s of raw ?? []) {
    const key = str(s.property) ?? str(s.timestamp);
    const property = key ? ctx.property(key) : null;
    if (!property) continue;
    sorts.push({
      propertyId: property.id,
      direction: s.direction === 'descending' ? 'desc' : 'asc',
    });
  }
  return sorts;
}

const DATE_BUCKETS = new Set<DateBucket>(['relative', 'day', 'week', 'month', 'year']);

export function convertGroupBy(raw: unknown, ctx: ViewContext): GroupBy | null {
  const g = obj(raw);
  const key = str(g.property_id) ?? str(g.property_name);
  const property = key ? ctx.property(key) : null;
  if (!property) return null;
  const group: GroupBy = { propertyId: property.id };
  const sub = g.type === 'formula' ? obj(g.group_by) : g;
  const by = sub.group_by;
  if (typeof by === 'string' && DATE_BUCKETS.has(by as DateBucket))
    group.dateBucket = by as DateBucket;
  if (by === 'exact') group.textBucket = 'exact';
  if (by === 'alphabet_prefix') group.textBucket = 'alphabetical';
  if (g.type === 'status') group.statusBucket = by === 'option' ? 'option' : 'group';
  if (by === 'range' && typeof sub.range_size === 'number') {
    group.numberRange = {
      start: typeof sub.range_start === 'number' ? sub.range_start : 0,
      end: typeof sub.range_end === 'number' ? sub.range_end : 1000,
      step: sub.range_size,
    };
  }
  const sort = obj(sub.sort ?? g.sort).type;
  if (sort === 'ascending') group.sort = 'asc';
  if (sort === 'descending') group.sort = 'desc';
  if (g.hide_empty_groups === true) group.hideEmpty = true;
  return group;
}

export function convertProperties(raw: unknown, ctx: ViewContext): ViewProperty[] {
  if (!Array.isArray(raw)) return [];
  const out: ViewProperty[] = [];
  for (const p of raw.map(obj)) {
    const key = str(p.property_id) ?? str(p.property_name);
    const property = key ? ctx.property(key) : null;
    if (!property || out.some((o) => o.id === property.id)) continue;
    out.push({
      id: property.id,
      visible: p.visible !== false,
      ...(typeof p.width === 'number' && p.width > 0 ? { width: Math.round(p.width) } : {}),
    });
  }
  return out;
}

// --- Charts and dashboards -------------------------------------------------------------

const CHART_TYPES: Record<string, ChartConfig['type']> = {
  column: 'bar',
  bar: 'horizontalBar',
  line: 'line',
  donut: 'donut',
};
const CHART_SORTS: Record<string, ChartConfig['sort']> = {
  manual: 'manual',
  x_ascending: 'xAsc',
  x_descending: 'xDesc',
  y_ascending: 'yAsc',
  y_descending: 'yDesc',
};
const Y_CALCS = new Set(['sum', 'average', 'median', 'min', 'max']);

function convertChart(c: Record<string, unknown>, ctx: ViewContext): ChartConfig {
  const chart: ChartConfig = { ...DEFAULT_VIEW_CONFIG.chart };
  const type = str(c.chart_type);
  if (type && CHART_TYPES[type]) chart.type = CHART_TYPES[type];
  else if (type) ctx.warn(`The ${type} chart “${ctx.where}” came across as a bar chart`);
  chart.x = convertGroupBy(c.x_axis, ctx);
  const y = obj(c.y_axis ?? c.value);
  const yProperty = str(y.property_id) ? ctx.property(str(y.property_id)!) : null;
  chart.y =
    yProperty && typeof y.aggregator === 'string' && Y_CALCS.has(y.aggregator)
      ? {
          kind: 'property',
          propertyId: yProperty.id,
          calc: y.aggregator as 'sum' | 'average' | 'median' | 'min' | 'max',
        }
      : { kind: 'count' };
  chart.series = convertGroupBy(c.stack_by, ctx);
  chart.stacked = !!chart.series && c.group_style !== 'side_by_side';
  const sort = str(c.sort);
  if (sort && CHART_SORTS[sort]) chart.sort = CHART_SORTS[sort];
  if (c.legend_position === 'off') chart.legend = false;
  else if (c.legend_position) chart.legend = true;
  if (typeof c.show_data_labels === 'boolean') chart.labels = c.show_data_labels;
  if (typeof c.hide_empty_groups === 'boolean') chart.hideEmpty = c.hide_empty_groups;
  return chart;
}

const ZOOMS: Record<string, TimelineZoom> = {
  hours: 'hours',
  day: 'day',
  week: 'week',
  bi_week: 'biweek',
  month: 'month',
  quarter: 'quarter',
  year: 'year',
  '5_years': 'year',
};

/** A Notion view → ours (its dashboard widgets are filled in by `dashboardWidgets`). */
export function convertView(view: NotionView, ctx: ViewContext): ConvertedView {
  const c = obj(view.configuration);
  let type = TYPES[view.type];
  if (!type) {
    ctx.warn(
      `The ${view.type} view “${view.name || 'Untitled'}” in “${ctx.where}” came across as a table`,
    );
    type = 'table';
  }
  const config: Partial<ViewConfig> = {
    filter: convertFilter(view.filter, ctx),
    sorts: convertSorts(view.sorts, ctx),
  };
  const properties = convertProperties(c.properties ?? c.table_properties, ctx);
  if (properties.length) config.properties = properties;
  if (c.group_by) config.groupBy = convertGroupBy(c.group_by, ctx);
  if (c.sub_group_by) config.subGroupBy = convertGroupBy(c.sub_group_by, ctx);
  if (typeof c.wrap_cells === 'boolean') config.wrap = c.wrap_cells;
  if (typeof c.frozen_column_index === 'number' && c.frozen_column_index > 0)
    config.frozenColumns = c.frozen_column_index;

  if (type === 'gallery' || type === 'board') {
    const cover = obj(c.cover);
    const coverProperty = str(cover.property_id) ? ctx.property(str(cover.property_id)!) : null;
    if (cover.type === 'page_cover') config.cardPreview = { kind: 'cover' };
    else if (cover.type === 'page_content' || cover.type === 'page_content_first')
      config.cardPreview = { kind: 'content' };
    else if (cover.type === 'property' && coverProperty)
      config.cardPreview = { kind: 'property', propertyId: coverProperty.id };
    else if (type === 'board' && !c.cover) config.cardPreview = { kind: 'none' };
    if (c.cover_size === 'small' || c.cover_size === 'medium' || c.cover_size === 'large')
      config.cardSize = c.cover_size;
    if (c.cover_aspect === 'contain') config.fitImage = true;
  }
  if (type === 'calendar' || type === 'timeline') {
    const date = str(c.date_property_id) ? ctx.property(str(c.date_property_id)!) : null;
    if (date) config.dateProperty = date.id;
  }
  if (type === 'calendar' && (c.view_range === 'week' || c.view_range === 'month'))
    config.calendarMode = c.view_range;
  if (type === 'timeline') {
    const end = str(c.end_date_property_id) ? ctx.property(str(c.end_date_property_id)!) : null;
    if (end) config.endDateProperty = end.id;
    const zoom = str(obj(c.preference).zoom_level);
    if (zoom && ZOOMS[zoom]) config.timelineZoom = ZOOMS[zoom];
    if (typeof c.show_table === 'boolean') config.timelineTable = c.show_table;
    if (str(obj(c.arrows_by).property_id)) config.showDependencies = true;
  }
  if (type === 'chart') config.chart = convertChart(c, ctx);
  return { name: view.name?.trim() || defaultName(type), type, config };
}

const defaultName = (type: ViewType) => type[0]!.toUpperCase() + type.slice(1);

/** A dashboard's widgets: the views it shows, by our view ids (those not imported are noted). */
export function dashboardWidgets(
  view: NotionView,
  /** Our view for a Notion view: in this database, or (`databaseId`) another one. */
  viewIdOf: (notionViewId: string) => { viewId: string; databaseId?: string } | null,
  ctx: ViewContext,
): ViewConfig['dashboard'] {
  const rows = (obj(view.configuration).rows as unknown[] | undefined) ?? [];
  const widgets: ViewConfig['dashboard']['widgets'] = [];
  let missing = 0;
  for (const row of rows.map(obj)) {
    const list = ((row.widgets as unknown[] | undefined) ?? []).map(obj);
    const width = Math.max(1, Math.min(3, Math.floor(3 / Math.max(1, list.length)))) as 1 | 2 | 3;
    for (const w of list) {
      const ours = str(w.view_id) ? viewIdOf(str(w.view_id)!) : null;
      if (!ours) {
        missing++;
        continue;
      }
      widgets.push({
        id: newId(),
        kind: 'view',
        title: '',
        width,
        viewId: ours.viewId,
        ...(ours.databaseId && { databaseId: ours.databaseId }),
      });
    }
  }
  if (missing)
    ctx.warn(
      `The dashboard “${view.name || 'Untitled'}” in “${ctx.where}” shows views that weren’t imported: those ${missing} widgets were left out`,
    );
  return { widgets };
}
