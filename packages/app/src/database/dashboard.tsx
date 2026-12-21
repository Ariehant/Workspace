/**
 * Dashboard view (Phase 8 #19): widgets in a grid over the rows the view's own filter keeps.
 * A widget is a number (the page count, or a calculation over a property), a chart (settings
 * of its own), or another view in a box of its own, of this database or another one (loaded
 * only while a widget shows it). A shared filter above them all is matched in each widget's
 * database by property name ("Assigned to me" over tasks and issues alike).
 */
import { getPage, isInTrash, listPages } from '@workspace/core';
import {
  addWidget,
  isLiveRow,
  newSharedCondition,
  sharedChoices,
  sharedFilter,
  SHARED_LABELS,
  calculationInfo,
  calculationsFor,
  moveWidget,
  newWidget,
  numberWidgetText,
  removeWidget,
  runView,
  updateView,
  updateWidget,
  widgetTitle,
  GROUPABLE_TYPES,
  type DashboardConfig,
  type DashboardWidget,
  type DatabaseSnapshot,
  type DisplayContext,
  type Property,
  type Row,
  type SharedCondition,
  type SharedKind,
  type View,
  type ViewResult,
} from '@workspace/database';
import {
  Menu,
  MenuContent,
  MenuItem,
  MenuRadioGroup,
  MenuRadioItem,
  MenuSeparator,
  MenuSub,
  MenuSubContent,
  MenuSubTrigger,
  MenuTrigger,
  cn,
} from '@workspace/ui';
import {
  ArrowLeft,
  ArrowRight,
  ArrowUpRight,
  BarChart3,
  Database,
  Filter,
  Hash,
  LayoutGrid,
  MoreHorizontal,
  Plus,
  Ruler,
  Sigma,
  Trash2,
  X,
} from 'lucide-react';
import { useState, type ReactNode } from 'react';
import { useApp } from '../context';
import type { LayoutViewProps } from './cards';
import { ChartCanvas, ChartSettings } from './chart';
import type { LayoutSource } from './database-view';
import { useDatabase, useRegistryVersion } from './hooks';

export interface DashboardViewProps extends LayoutViewProps {
  /** The views next to this one (a view widget shows one of them). */
  views: readonly View[];
  onOpenView(viewId: string): void;
  /** Draws another view's layout (as its tab would). */
  renderLayout(view: View, result: ViewResult): ReactNode;
  /** The same, for a view of another database. */
  renderLayoutOf(source: LayoutSource): (view: View, result: ViewResult) => ReactNode;
}

/** What a widget reads: its database, the rows it starts from, and how to draw its views. */
interface Source {
  own: boolean;
  /** The database's name (shown on widgets of another database). */
  name: string;
  snapshot: DatabaseSnapshot;
  /** Its views a widget can show. */
  views: readonly View[];
  /** Its rows after the dashboard's filter (its own) and the shared filter. */
  rows: Row[];
  /** Shared-filter properties it lacks. */
  missing: string[];
  ctx: DisplayContext;
  renderLayout(view: View, result: ViewResult): ReactNode;
}

const DAYS = [1, 3, 7, 14, 30];

/** Views a widget can show: those that lay out rows (not forms, nor dashboards). */
const showable = (v: View) => v.type !== 'dashboard' && v.type !== 'form';

const WIDTHS: { width: DashboardWidget['width']; label: string }[] = [
  { width: 1, label: 'A third' },
  { width: 2, label: 'Two thirds' },
  { width: 3, label: 'Full width' },
];

const SPAN: Record<DashboardWidget['width'], string> = {
  1: 'md:col-span-1',
  2: 'md:col-span-2',
  3: 'md:col-span-3',
};

export default function DashboardView(props: DashboardViewProps) {
  const { handle, snapshot, view, editable, views, result, ctx } = props;
  const { workspace, databases } = useApp();
  const config = view.dashboard;
  const canEdit = editable && !snapshot.meta.lockViews;
  const set = (dashboard: DashboardConfig) => updateView(handle.doc, view.id, { dashboard });
  const others = views.filter((v) => v.id !== view.id && showable(v));
  const firstGroupable = snapshot.properties.find(
    (p) => GROUPABLE_TYPES.includes(p.type) && p.type !== 'title',
  );
  // The shared filter: the dashboard's (saved by those who may), or theirs alone, here.
  const [ownShared, setOwnShared] = useState<SharedCondition[] | null>(null);
  const shared = (!canEdit && ownShared) || config.shared || [];
  const setShared = (next: SharedCondition[]) => {
    if (!canEdit) return setOwnShared(next);
    const { shared: _old, ...rest } = config;
    set(next.length > 0 ? { ...rest, shared: next } : rest);
  };
  // Other databases a widget can show (this one is "This database").
  const otherDatabases = listPages(workspace)
    .filter((p) => p.kind === 'database' && p.id !== handle.id && !isInTrash(workspace, p.id))
    .sort((a, b) => a.title.localeCompare(b.title));
  // Property names for the shared filter: this database's and those its widgets show.
  useRegistryVersion();
  const shownProperties = [
    snapshot.properties,
    ...[...new Set(config.widgets.map((w) => w.databaseId))].flatMap((id) => {
      const other = id && id !== handle.id ? databases.get(id)?.snapshot() : undefined;
      return other ? [other.properties] : [];
    }),
  ];
  const filter = sharedFilter(shared, snapshot.properties, ctx);
  const own: Source = {
    own: true,
    name: getPage(workspace, handle.id)?.title || 'Untitled',
    snapshot,
    views: others,
    rows: shared.length > 0 ? result.rows.filter(filter.test) : result.rows,
    missing: filter.missing,
    ctx,
    renderLayout: props.renderLayout,
  };

  return (
    <div data-testid="dashboard-view" className="pt-2 pb-4 text-sm">
      <div className="flex min-h-10 flex-wrap items-center gap-1.5 py-1">
        <SharedBar
          conditions={shared}
          databases={shownProperties}
          onChange={setShared}
          hasWidgets={config.widgets.length > 0}
        />
        {canEdit && (
          <Menu>
            <MenuTrigger asChild>
              <button
                type="button"
                className="ml-auto flex h-7 items-center gap-1 rounded px-1.5 text-muted hover:bg-hover"
              >
                <Plus size={15} /> Add a widget
              </button>
            </MenuTrigger>
            <MenuContent align="end" aria-label="Add a widget">
              <MenuItem
                icon={<Hash size={15} />}
                onSelect={() => set(addWidget(config, newWidget('number')))}
              >
                Number
              </MenuItem>
              <MenuItem
                icon={<BarChart3 size={15} />}
                onSelect={() =>
                  set(
                    addWidget(
                      config,
                      newWidget('chart', {
                        x: firstGroupable ? { propertyId: firstGroupable.id } : null,
                      }),
                    ),
                  )
                }
              >
                Chart
              </MenuItem>
              <MenuSub>
                <MenuSubTrigger icon={<LayoutGrid size={15} />} disabled={others.length === 0}>
                  View
                </MenuSubTrigger>
                <MenuSubContent aria-label="Views">
                  {others.map((v) => (
                    <MenuItem
                      key={v.id}
                      onSelect={() => set(addWidget(config, newWidget('view', { viewId: v.id })))}
                    >
                      {v.name}
                    </MenuItem>
                  ))}
                </MenuSubContent>
              </MenuSub>
              <MenuSub>
                <MenuSubTrigger
                  icon={<Database size={15} />}
                  disabled={otherDatabases.length === 0}
                >
                  Another database
                </MenuSubTrigger>
                <MenuSubContent aria-label="Databases" className="max-h-80 overflow-y-auto">
                  {otherDatabases.map((d) => (
                    <MenuItem
                      key={d.id}
                      onSelect={() =>
                        set(addWidget(config, { ...newWidget('view'), databaseId: d.id }))
                      }
                    >
                      {d.title || 'Untitled'}
                    </MenuItem>
                  ))}
                </MenuSubContent>
              </MenuSub>
            </MenuContent>
          </Menu>
        )}
      </div>
      {config.widgets.length === 0 ? (
        <p className="py-6 text-center text-faint" data-testid="dashboard-empty">
          {canEdit ? 'No widgets yet: add a number, a chart or a view.' : 'No widgets yet.'}
        </p>
      ) : (
        <div className="grid grid-cols-1 gap-3 md:grid-cols-3">
          {config.widgets.map((widget, index) => {
            const widgetProps: Omit<WidgetProps, 'source'> = {
              ...props,
              widget,
              databases: otherDatabases,
              canEdit,
              first: index === 0,
              last: index === config.widgets.length - 1,
              onChange: (changes) => set(updateWidget(config, widget.id, changes)),
              onMove: (by) => set(moveWidget(config, widget.id, by)),
              onRemove: () => set(removeWidget(config, widget.id)),
            };
            return widget.databaseId && widget.databaseId !== handle.id ? (
              <OtherDatabaseWidget
                key={widget.id}
                {...widgetProps}
                databaseId={widget.databaseId}
                shared={shared}
              />
            ) : (
              <Widget key={widget.id} {...widgetProps} source={own} />
            );
          })}
        </div>
      )}
    </div>
  );
}

/** A widget of another database: loads it (through the registry) while it's shown. */
function OtherDatabaseWidget(
  props: Omit<WidgetProps, 'source'> & { databaseId: string; shared: SharedCondition[] },
) {
  const { databaseId, shared, ctx, renderLayoutOf } = props;
  const { workspace, databases, pages } = useApp();
  const loaded = useDatabase(databaseId);
  const gone = !databases.exists(databaseId) || isInTrash(workspace, databaseId);
  if (!loaded) {
    return (
      <WidgetFrame {...props} title={gone ? 'Database' : 'Loading…'} source={null}>
        {gone ? (
          <p className="py-3 text-faint" data-testid="widget-database-gone">
            This database isn’t there any more.
          </p>
        ) : (
          <div className="h-24" aria-busy="true" />
        )}
      </WidgetFrame>
    );
  }
  const { snapshot } = loaded;
  const otherCtx = { ...ctx, pages: snapshot.related };
  const filter = sharedFilter(shared, snapshot.properties, otherCtx);
  const source: Source = {
    own: false,
    name: getPage(workspace, databaseId)?.title || 'Untitled',
    snapshot,
    views: snapshot.views.filter((v) => v.viewSet === databaseId && showable(v)),
    rows: snapshot.rows.filter((r) => isLiveRow(r) && filter.test(r)),
    missing: filter.missing,
    ctx: otherCtx,
    renderLayout: renderLayoutOf({ ...loaded, role: pages.role(databaseId) }),
  };
  return <Widget {...props} source={source} />;
}

interface WidgetProps extends DashboardViewProps {
  widget: DashboardWidget;
  /** What it shows (null: its database isn't loaded, or is gone). */
  source: Source | null;
  /** Other databases it could show. */
  databases: readonly { id: string; title: string }[];
  canEdit: boolean;
  first: boolean;
  last: boolean;
  onChange(changes: Partial<Omit<DashboardWidget, 'id'>>): void;
  onMove(by: -1 | 1): void;
  onRemove(): void;
}

function Widget(props: WidgetProps & { source: Source }) {
  const { widget, source } = props;
  const title = widgetTitle(
    widget,
    source.snapshot.properties,
    (id) => source.views.find((v) => v.id === id)?.name,
  );
  return (
    <WidgetFrame {...props} title={title}>
      {source.missing.length > 0 && (
        <p className="mb-1 text-xs text-faint" data-testid="widget-filter-missing">
          Filter not applied: no {source.missing.map((m) => `‘${m}’`).join(', ')} here
        </p>
      )}
      <WidgetBody {...props} />
    </WidgetFrame>
  );
}

/** A widget's box: its title, settings and menu, around what it shows. */
function WidgetFrame(props: WidgetProps & { title: string; children: ReactNode }) {
  const { widget, source, canEdit, onChange, title } = props;
  const headingId = `widget-${widget.id}`;
  const shownViewId = source && shownView(widget, source)?.id;
  return (
    <section
      aria-labelledby={headingId}
      data-testid="dashboard-widget"
      data-kind={widget.kind}
      data-database-id={widget.databaseId}
      className={cn(
        'flex min-w-0 flex-col rounded-lg border border-line bg-surface p-3',
        SPAN[widget.width],
      )}
    >
      <header className="mb-2 flex min-h-7 items-center gap-1">
        <h2 id={headingId} className="flex min-w-0 flex-1 items-center font-medium">
          {canEdit ? (
            <WidgetTitle
              value={widget.title}
              shown={title}
              onChange={(t) => onChange({ title: t })}
            />
          ) : (
            <span className="truncate px-1">{title}</span>
          )}
          {source && !source.own && (
            <span
              className="ml-1 flex shrink-0 items-center gap-1 truncate text-xs font-normal text-faint"
              data-testid="widget-database"
            >
              <Database size={12} /> {source.name}
            </span>
          )}
        </h2>
        {widget.kind === 'chart' && canEdit && source && (
          <ChartSettings
            config={widget.chart!}
            properties={source.snapshot.properties}
            onChange={(chart) => onChange({ chart })}
            label="Chart"
          />
        )}
        {widget.kind === 'view' && source?.own && shownViewId && (
          <button
            type="button"
            onClick={() => props.onOpenView(shownViewId)}
            className="flex h-7 items-center gap-1 rounded px-1.5 text-muted hover:bg-hover"
          >
            <ArrowUpRight size={15} /> Open
          </button>
        )}
        {canEdit && <WidgetMenu {...props} />}
      </header>
      {props.children}
    </section>
  );
}

/** The view a view widget shows: its own, or (none chosen) the database's first. */
function shownView(widget: DashboardWidget, source: Source): View | undefined {
  if (widget.kind !== 'view') return undefined;
  if (widget.viewId) return source.views.find((v) => v.id === widget.viewId);
  return source.own ? undefined : source.views[0];
}

/** The title: a button that edits it in place (emptied: the widget's own default again). */
function WidgetTitle({
  value,
  shown,
  onChange,
}: {
  value: string;
  shown: string;
  onChange(value: string): void;
}) {
  const [text, setText] = useState<string | null>(null);
  if (text === null) {
    return (
      <button
        type="button"
        title="Rename"
        onClick={() => setText(value)}
        className="min-w-0 truncate rounded px-1 text-left hover:bg-hover"
      >
        {shown}
      </button>
    );
  }
  const commit = () => {
    if (text.trim() !== value) onChange(text.trim());
    setText(null);
  };
  return (
    <input
      aria-label="Widget title"
      autoFocus
      value={text}
      placeholder={shown}
      onChange={(e) => setText(e.target.value)}
      onBlur={commit}
      onKeyDown={(e) => {
        if (e.key === 'Enter') commit();
        if (e.key === 'Escape') setText(null);
      }}
      className="min-w-0 flex-1 rounded bg-hover px-1 outline-none"
    />
  );
}

function WidgetMenu(props: WidgetProps & { title: string }) {
  const { widget, source, databases, first, last, onChange, title } = props;
  const properties = source?.snapshot.properties ?? [];
  const views = source?.views ?? [];
  return (
    <Menu>
      <MenuTrigger asChild>
        <button
          type="button"
          aria-label={`Widget options: ${title}`}
          className="flex size-7 items-center justify-center rounded text-muted hover:bg-hover"
        >
          <MoreHorizontal size={16} />
        </button>
      </MenuTrigger>
      <MenuContent align="end" aria-label="Widget options">
        <MenuSub>
          <MenuSubTrigger icon={<Database size={15} />}>Database</MenuSubTrigger>
          <MenuSubContent aria-label="Database" className="max-h-80 overflow-y-auto">
            <MenuRadioGroup
              value={widget.databaseId ?? ''}
              onValueChange={(id) => {
                if (id === (widget.databaseId ?? '')) return;
                // Its settings were the other database's properties and views.
                onChange({
                  databaseId: id || undefined,
                  viewId: undefined,
                  ...(widget.number && { number: { propertyId: null, calc: 'countAll' } }),
                  ...(widget.chart && { chart: { ...widget.chart, x: null, series: null } }),
                });
              }}
            >
              <MenuRadioItem value="">This database</MenuRadioItem>
              {databases.map((d) => (
                <MenuRadioItem key={d.id} value={d.id}>
                  {d.title || 'Untitled'}
                </MenuRadioItem>
              ))}
            </MenuRadioGroup>
          </MenuSubContent>
        </MenuSub>
        {widget.kind === 'number' && <NumberSettings {...props} properties={properties} />}
        {widget.kind === 'view' && (
          <MenuSub>
            <MenuSubTrigger icon={<LayoutGrid size={15} />}>Show view</MenuSubTrigger>
            <MenuSubContent>
              <MenuRadioGroup
                value={(source && shownView(widget, source)?.id) ?? ''}
                onValueChange={(viewId) => onChange({ viewId })}
              >
                {views.map((v) => (
                  <MenuRadioItem key={v.id} value={v.id}>
                    {v.name}
                  </MenuRadioItem>
                ))}
              </MenuRadioGroup>
            </MenuSubContent>
          </MenuSub>
        )}
        <MenuSub>
          <MenuSubTrigger icon={<Ruler size={15} />}>Width</MenuSubTrigger>
          <MenuSubContent>
            <MenuRadioGroup
              value={String(widget.width)}
              onValueChange={(w) => onChange({ width: Number(w) as DashboardWidget['width'] })}
            >
              {WIDTHS.map((w) => (
                <MenuRadioItem key={w.width} value={String(w.width)}>
                  {w.label}
                </MenuRadioItem>
              ))}
            </MenuRadioGroup>
          </MenuSubContent>
        </MenuSub>
        <MenuSeparator />
        <MenuItem icon={<ArrowLeft size={15} />} disabled={first} onSelect={() => props.onMove(-1)}>
          Move earlier
        </MenuItem>
        <MenuItem icon={<ArrowRight size={15} />} disabled={last} onSelect={() => props.onMove(1)}>
          Move later
        </MenuItem>
        <MenuSeparator />
        <MenuItem icon={<Trash2 size={15} />} danger onSelect={props.onRemove}>
          Remove widget
        </MenuItem>
      </MenuContent>
    </Menu>
  );
}

/** A number widget's property and calculation. */
function NumberSettings({
  widget,
  properties,
  onChange,
}: WidgetProps & { properties: readonly Property[] }) {
  const number = widget.number ?? { propertyId: null, calc: 'countAll' as const };
  const property = properties.find((p) => p.id === number.propertyId);
  const choices = properties.filter((p) => p.type !== 'button');
  return (
    <>
      <MenuSub>
        <MenuSubTrigger icon={<Hash size={15} />}>Property</MenuSubTrigger>
        <MenuSubContent className="max-h-80 overflow-y-auto">
          <MenuRadioGroup
            value={property?.id ?? ''}
            onValueChange={(id) => {
              const p = properties.find((q) => q.id === id);
              if (!p) return onChange({ number: { propertyId: null, calc: 'countAll' } });
              const keep = calculationInfo(p.type, number.calc);
              const calc = keep
                ? number.calc
                : p.type === 'number'
                  ? 'sum'
                  : calculationsFor(p.type)[0]!.id;
              onChange({ number: { propertyId: p.id, calc } });
            }}
          >
            <MenuRadioItem value="">Page count</MenuRadioItem>
            {choices.map((p) => (
              <MenuRadioItem key={p.id} value={p.id}>
                {p.name}
              </MenuRadioItem>
            ))}
          </MenuRadioGroup>
        </MenuSubContent>
      </MenuSub>
      {property && (
        <MenuSub>
          <MenuSubTrigger icon={<Sigma size={15} />}>Calculate</MenuSubTrigger>
          <MenuSubContent>
            <MenuRadioGroup
              value={number.calc}
              onValueChange={(calc) =>
                onChange({
                  number: { propertyId: property.id, calc: calc as typeof number.calc },
                })
              }
            >
              {calculationsFor(property.type).map((c) => (
                <MenuRadioItem key={c.id} value={c.id}>
                  {c.label}
                </MenuRadioItem>
              ))}
            </MenuRadioGroup>
          </MenuSubContent>
        </MenuSub>
      )}
      <MenuSeparator />
    </>
  );
}

function WidgetBody(props: WidgetProps & { source: Source }) {
  const { widget, source } = props;
  const { snapshot, rows, ctx } = source;
  if (widget.kind === 'number') {
    return (
      <p className="py-3 text-3xl font-semibold tabular-nums" data-testid="widget-number">
        {numberWidgetText(rows, snapshot.properties, widget, ctx)}
      </p>
    );
  }
  if (widget.kind === 'chart') {
    return (
      <ChartCanvas
        config={widget.chart!}
        rows={rows}
        properties={snapshot.properties}
        ctx={ctx}
        height={240}
      />
    );
  }
  const shown = shownView(widget, source);
  if (!shown || !showable(shown)) {
    return <p className="py-3 text-faint">This view isn’t there any more.</p>;
  }
  // The view's layout over the rows this widget keeps (the filters above, then the view's).
  const result = runView({ ...snapshot, rows }, shown, ctx);
  return (
    <div
      className="max-h-[420px] overflow-auto"
      data-scroll-root
      data-testid="widget-view"
      data-view-type={shown.type}
    >
      <div>{source.renderLayout(shown, result)}</div>
    </div>
  );
}

/** The shared filter's chips, and a menu to add one. */
function SharedBar({
  conditions,
  databases,
  onChange,
  hasWidgets,
}: {
  conditions: SharedCondition[];
  databases: readonly (readonly Property[])[];
  onChange(conditions: SharedCondition[]): void;
  hasWidgets: boolean;
}) {
  if (!hasWidgets && conditions.length === 0) return null;
  const kinds: SharedKind[] = ['assignedToMe', 'notDone', 'dueWithin', 'text'];
  const replace = (i: number, c: SharedCondition) =>
    onChange(conditions.map((old, j) => (j === i ? c : old)));
  return (
    <div className="flex flex-wrap items-center gap-1.5" data-testid="dashboard-shared">
      {conditions.map((c, i) => (
        <SharedChip
          key={i}
          condition={c}
          databases={databases}
          onChange={(next) => replace(i, next)}
          onRemove={() => onChange(conditions.filter((_, j) => j !== i))}
        />
      ))}
      <Menu>
        <MenuTrigger asChild>
          <button
            type="button"
            data-testid="dashboard-shared-add"
            className="flex h-7 items-center gap-1 rounded px-1.5 text-muted hover:bg-hover"
          >
            <Filter size={14} /> {conditions.length > 0 ? 'Add' : 'Filter every widget'}
          </button>
        </MenuTrigger>
        <MenuContent align="start" aria-label="Filter every widget">
          {kinds.map((kind) => {
            const next = newSharedCondition(kind, databases);
            return (
              <MenuItem
                key={kind}
                disabled={!next}
                onSelect={() => next && onChange([...conditions, next])}
              >
                {SHARED_LABELS[kind]}
              </MenuItem>
            );
          })}
        </MenuContent>
      </Menu>
    </div>
  );
}

function SharedChip({
  condition,
  databases,
  onChange,
  onRemove,
}: {
  condition: SharedCondition;
  databases: readonly (readonly Property[])[];
  onChange(condition: SharedCondition): void;
  onRemove(): void;
}) {
  const label = SHARED_LABELS[condition.kind];
  const shownLabel =
    condition.kind === 'text'
      ? label
      : condition.kind === 'dueWithin'
        ? `${condition.property} within ${condition.days} day${condition.days === 1 ? '' : 's'}`
        : `${label} · ${condition.property}`;
  return (
    <span
      data-testid="dashboard-shared-chip"
      data-kind={condition.kind}
      className="flex h-7 items-center gap-0.5 rounded-full border border-line bg-accent/10 pl-2 text-accent"
    >
      {condition.kind === 'text' ? (
        <>
          <span>{label}</span>
          <input
            aria-label="Title contains"
            value={condition.text}
            placeholder="text"
            onChange={(e) => onChange({ ...condition, text: e.target.value })}
            className="w-24 bg-transparent px-1 text-fg outline-none"
          />
        </>
      ) : (
        <Menu>
          <MenuTrigger asChild>
            <button type="button" className="truncate">
              {shownLabel}
            </button>
          </MenuTrigger>
          <MenuContent align="start" aria-label={label}>
            <MenuRadioGroup
              value={condition.property}
              onValueChange={(property) => onChange({ ...condition, property })}
            >
              {sharedChoices(condition.kind, databases).map((name) => (
                <MenuRadioItem key={name} value={name}>
                  {name}
                </MenuRadioItem>
              ))}
            </MenuRadioGroup>
            {condition.kind === 'dueWithin' && (
              <>
                <MenuSeparator />
                <MenuRadioGroup
                  value={String(condition.days)}
                  onValueChange={(days) => onChange({ ...condition, days: Number(days) })}
                >
                  {DAYS.map((d) => (
                    <MenuRadioItem key={d} value={String(d)}>
                      Within {d} day{d === 1 ? '' : 's'}
                    </MenuRadioItem>
                  ))}
                </MenuRadioGroup>
              </>
            )}
          </MenuContent>
        </Menu>
      )}
      <button
        type="button"
        aria-label={`Remove filter: ${shownLabel}`}
        onClick={onRemove}
        className="flex size-6 items-center justify-center rounded-full hover:bg-hover"
      >
        <X size={12} />
      </button>
    </span>
  );
}
