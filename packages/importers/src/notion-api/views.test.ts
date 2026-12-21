import type { Property } from '@workspace/database';
import { describe, expect, it } from 'vitest';
import { convertFilter, convertView, dashboardWidgets, type ViewContext } from './views';

const props: Property[] = [
  { id: 'p-title', name: 'Name', type: 'title', config: {} },
  { id: 'p-done', name: 'Done', type: 'checkbox', config: {} },
  { id: 'p-due', name: 'Due', type: 'date', config: {} },
  {
    id: 'p-tags',
    name: 'Tags',
    type: 'multiSelect',
    config: { options: [{ id: 'o1', name: 'Lab', color: 'blue' }] },
  },
  { id: 'p-score', name: 'Score', type: 'formula', config: { expression: '1 + 1' } },
  { id: 'p-project', name: 'Project', type: 'relation', config: {} },
] as Property[];
const NOTION: Record<string, string> = {
  title: 'p-title',
  dn: 'p-done',
  du: 'p-due',
  tg: 'p-tags',
  sc: 'p-score',
  pj: 'p-project',
};

function context() {
  const warnings: string[] = [];
  const ctx: ViewContext = {
    property: (key) => props.find((p) => p.id === NOTION[key] || p.name === key) ?? null,
    userOf: () => null,
    pageTitle: (id) => (id === 'page-1' ? 'Robot arm' : null),
    warn: (m) => warnings.push(m),
    where: 'Tasks',
  };
  return { ctx, warnings };
}

const strip = (v: unknown): unknown =>
  JSON.parse(JSON.stringify(v, (k, x: unknown) => (k === 'id' ? undefined : x)));

describe('Notion views', () => {
  it('turns compound filters into groups, with relative dates and formulas', () => {
    const { ctx, warnings } = context();
    const filter = convertFilter(
      {
        or: [
          { property: 'dn', checkbox: { does_not_equal: true } },
          {
            and: [
              { property: 'du', date: { next_week: {} } },
              { property: 'du', date: { on_or_after: 'today' } },
              { property: 'tg', multi_select: { contains: 'Lab' } },
              { property: 'sc', formula: { number: { greater_than: 1 } } },
            ],
          },
          { property: 'gone', rich_text: { contains: 'x' } },
        ],
      },
      ctx,
    );
    expect(strip(filter)).toEqual({
      type: 'group',
      conjunction: 'or',
      filters: [
        { type: 'rule', propertyId: 'p-done', operator: 'is', value: false },
        {
          type: 'group',
          conjunction: 'and',
          filters: [
            {
              type: 'rule',
              propertyId: 'p-due',
              operator: 'isWithin',
              value: { direction: 'next', amount: 1, unit: 'week' },
            },
            {
              type: 'rule',
              propertyId: 'p-due',
              operator: 'isOnOrAfter',
              value: { kind: 'relative', relative: 'today' },
            },
            { type: 'rule', propertyId: 'p-tags', operator: 'contains', value: ['o1'] },
            { type: 'rule', propertyId: 'p-score', operator: 'gt', value: 1 },
          ],
        },
      ],
    });
    expect(warnings).toEqual([
      "A filter in “Tasks” is on a property that didn't come across, so it was left out",
    ]);
  });

  it('turns a relation filter on a page into one on its title', () => {
    const { ctx, warnings } = context();
    const filter = convertFilter(
      {
        and: [
          { property: 'pj', relation: { contains: 'page-1' } },
          { property: 'pj', relation: { does_not_contain: 'template-page' } },
        ],
      },
      ctx,
    );
    expect(strip(filter?.filters)).toEqual([
      { type: 'rule', propertyId: 'p-project', operator: 'contains', value: 'Robot arm' },
    ]);
    // One note for the page it couldn't name, not two.
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatch(/names a page that didn't come across/);
  });

  it('keeps a calendar’s date, a timeline’s zoom and a chart’s axes', () => {
    const { ctx } = context();
    expect(
      convertView(
        {
          object: 'view',
          id: 'v1',
          name: 'Deadlines',
          type: 'calendar',
          configuration: { type: 'calendar', date_property_id: 'du', view_range: 'week' },
        },
        ctx,
      ),
    ).toMatchObject({
      name: 'Deadlines',
      type: 'calendar',
      config: { dateProperty: 'p-due', calendarMode: 'week' },
    });
    expect(
      convertView(
        {
          object: 'view',
          id: 'v2',
          type: 'timeline',
          configuration: {
            type: 'timeline',
            date_property_id: 'du',
            preference: { zoom_level: 'bi_week' },
            show_table: false,
          },
        },
        ctx,
      ).config,
    ).toMatchObject({ dateProperty: 'p-due', timelineZoom: 'biweek', timelineTable: false });
    const chart = convertView(
      {
        object: 'view',
        id: 'v3',
        name: 'Tags',
        type: 'chart',
        configuration: {
          type: 'chart',
          chart_type: 'donut',
          x_axis: { type: 'multi_select', property_id: 'tg', sort: { type: 'ascending' } },
          y_axis: { aggregator: 'count' },
          legend_position: 'off',
        },
      },
      ctx,
    ).config.chart;
    expect(chart).toMatchObject({
      type: 'donut',
      x: { propertyId: 'p-tags', sort: 'asc' },
      y: { kind: 'count' },
      legend: false,
    });
  });
});

describe('Notion dashboards', () => {
  it('keep widgets of other databases, and note those not imported', () => {
    const { ctx, warnings } = context();
    const dashboard = dashboardWidgets(
      {
        object: 'view',
        id: 'dash',
        name: 'Overview',
        type: 'dashboard',
        configuration: {
          rows: [
            { widgets: [{ view_id: 'v-tasks' }, { view_id: 'v-issues' }] },
            { widgets: [{ view_id: 'v-gone' }] },
          ],
        },
      },
      (v) =>
        v === 'v-tasks'
          ? { viewId: 'ours-tasks' }
          : v === 'v-issues'
            ? { viewId: 'ours-issues', databaseId: 'db-issues' }
            : null,
      ctx,
    );
    expect(strip(dashboard)).toEqual({
      widgets: [
        { kind: 'view', title: '', width: 1, viewId: 'ours-tasks' },
        { kind: 'view', title: '', width: 1, viewId: 'ours-issues', databaseId: 'db-issues' },
      ],
    });
    expect(warnings).toEqual([
      'The dashboard “Overview” in “Tasks” shows views that weren’t imported: those 1 widgets were left out',
    ]);
  });
});
