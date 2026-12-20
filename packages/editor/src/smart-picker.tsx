import { computePosition, flip, offset, shift } from '@floating-ui/dom';
import { cn } from '@workspace/ui';
import { ChevronRight, Link2, Loader2, Search } from 'lucide-react';
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { AppIcon } from './app-icon';
import type { AppChoice, AppFilter, AppGroup, AppItem, EditorServices } from './services';

export interface SmartPickerProps {
  services: EditorServices;
  anchor: DOMRect;
  /** What's typed already (after `@`, say). */
  initialQuery?: string;
  /** Open on one app's pill, at its first level (`@github ›`). */
  initialPill?: string;
  /** Offer "Add as AI context" (Shift+Enter) too. */
  context?: boolean;
  onPick(choice: AppChoice | null): void;
}

/** How long typing settles before the apps are asked. */
const DEBOUNCE_MS = 220;
const isUrl = (text: string) => /^https?:\/\/\S+$/i.test(text.trim());

type Found = { groups: AppGroup[]; failed: { app: string; message: string }[] };
const NOTHING: Found = { groups: [], failed: [] };

/** An app's first level (drillable) first, then what search found that isn't already there. */
function merge(levels: Found, found: Found): Found {
  const groups = found.groups.map((g) => {
    const level = levels.groups.find((l) => l.pluginId === g.pluginId);
    if (!level) return g;
    const seen = new Set(level.items.map((i) => i.url ?? i.id));
    return { ...g, items: [...level.items, ...g.items.filter((i) => !seen.has(i.url ?? i.id))] };
  });
  for (const level of levels.groups) {
    if (!groups.some((g) => g.pluginId === level.pluginId)) groups.unshift(level);
  }
  return { groups, failed: found.failed };
}

/**
 * The connected-apps picker: a small popover at the caret, keyboard first. One search box,
 * pills to narrow it to one kind of app, results grouped by app showing only each thing's
 * logo, title and one line. ↑/↓ moves, Enter inserts a chip, Shift+Enter adds it as AI
 * context, Tab switches the pill, Esc closes. A pasted link an app owns becomes one result.
 *
 * Drill-down (Google Chat–style): with an app's pill on, its first level shows (your
 * repositories, My Drive, your labels); → or Tab opens the chosen thing (a repository's
 * branches, issues, files…), ← or Backspace in an empty box goes back up, and the
 * breadcrumb (`GitHub › AReX-Drone › Branches`) shows where you are. Typing narrows the
 * level. Anything can be tagged at any level, except categories ("Branches"), which Enter
 * opens.
 */
export function SmartPicker({
  services,
  anchor,
  initialQuery = '',
  initialPill,
  context,
  onPick,
}: SmartPickerProps) {
  const integrations = services.integrations;
  const canBrowse = !!integrations?.browse;
  const ref = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const [query, setQuery] = useState(initialQuery);
  const [pill, setPill] = useState<string | null>(initialPill ?? null);
  // What was opened, outermost first (the breadcrumb after the app).
  const [trail, setTrail] = useState<AppItem[]>([]);
  const [selected, setSelected] = useState(0);
  // The newest answer, and what it answered (a pill, a level and a query).
  const [answer, setAnswer] = useState<{ key: string; found: Found } | null>(null);
  const pills: AppFilter[] = useMemo(() => integrations?.apps() ?? [], [integrations]);
  const current = pills.find((p) => p.key === pill);
  const filter = current?.filter;
  const level = trail.at(-1) ?? null;

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    void computePosition({ getBoundingClientRect: () => anchor }, el, {
      placement: 'bottom-start',
      middleware: [offset(6), flip(), shift({ padding: 8 })],
    }).then(({ x, y }) => Object.assign(el.style, { left: `${x}px`, top: `${y}px` }));
  }, [anchor]);

  const q = query.trim();
  // Browsing: inside something, or an app's pill with nothing typed yet.
  const browsing = canBrowse && (!!level || (!!pill && q.length < 2));
  const asking = !!integrations && (browsing || q.length >= 2);
  const askKey = `${pill ?? ''}\n${level?.id ?? ''}\n${browsing ? 'b' : 's'}\n${q}`;
  const shown: Found = asking ? (answer?.found ?? NOTHING) : NOTHING;
  const loading = asking && answer?.key !== askKey;

  // Ask the apps once typing settles (at once when opening a level); only the newest answer
  // is shown.
  useEffect(() => {
    if (!integrations || !asking) return;
    let live = true;
    const key = askKey;
    const timer = setTimeout(
      () => {
        let work: Promise<Found>;
        if (browsing) {
          work = integrations.browse!(level?.id ?? null, filter, q);
        } else if (isUrl(q)) {
          work = integrations.preview({ url: q }).then((p) =>
            p
              ? {
                  groups: [
                    {
                      pluginId: p.item.pluginId,
                      app: p.item.app,
                      catalogKey: p.item.catalogKey,
                      items: [p.item],
                    },
                  ],
                  failed: [],
                }
              : NOTHING,
          );
        } else if (pill && canBrowse) {
          // One app, typed at its top: its first level by that name (to open), and search.
          work = Promise.all([
            integrations.browse!(null, filter, q).catch(() => NOTHING),
            integrations.search(q, filter),
          ]).then(([levels, found]) => merge(levels, found));
        } else {
          work = integrations.search(q, filter);
        }
        void work
          .catch(() => ({ groups: [], failed: [{ app: 'Your apps', message: 'It failed' }] }))
          .then((next) => {
            if (!live) return;
            setAnswer({ key, found: next });
            setSelected(0);
          });
      },
      browsing && !q ? 0 : DEBOUNCE_MS,
    );
    return () => {
      live = false;
      clearTimeout(timer);
    };
    // askKey stands for pill, level, mode and query.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [integrations, askKey]);

  const flat: AppItem[] = shown.groups.flatMap((g) => g.items);

  useEffect(() => {
    listRef.current
      ?.querySelector(`[data-index="${selected}"]`)
      ?.scrollIntoView({ block: 'nearest' });
  }, [selected]);

  const open = (item: AppItem | undefined) => {
    if (!item?.drillable || !canBrowse) return false;
    if (!pill) {
      // Opened from All: the app's pill comes on, so the breadcrumb starts with it.
      const its = pills.find(
        (p) =>
          p.filter.plugin === item.pluginId || (p.catalogKey && p.catalogKey === item.catalogKey),
      );
      if (its) setPill(its.key);
    }
    setTrail((t) => [...t, item]);
    setQuery('');
    setSelected(0);
    return true;
  };
  const back = (to = trail.length - 1) => {
    setTrail((t) => t.slice(0, Math.max(0, to)));
    setQuery('');
    setSelected(0);
    inputRef.current?.focus();
  };
  const choose = (item: AppItem | undefined, as: AppChoice['as']) => {
    if (!item) return;
    // A category ("Branches") is only opened.
    if (item.taggable === false) {
      if (as === 'chip') open(item);
      return;
    }
    onPick({ item, as: as === 'context' && context ? 'context' : 'chip' });
  };
  const cyclePill = (step: number) => {
    const keys = [null, ...pills.map((p) => p.key)];
    const at = keys.indexOf(pill);
    setPill(keys[(at + step + keys.length) % keys.length] ?? null);
    setTrail([]);
    setSelected(0);
  };

  const appLabel = current?.label ?? level?.app ?? null;
  const crumbs =
    appLabel && (pill || trail.length > 0) ? [appLabel, ...trail.map((t) => t.title)] : [];
  const anyDrillable = canBrowse && flat.some((i) => i.drillable);
  let index = -1;
  return (
    <div
      ref={ref}
      className="ws-floating w-[26rem] max-w-[calc(100vw-2rem)] rounded-lg bg-menu p-1 text-sm text-fg shadow-menu"
      data-testid="smart-picker"
      onMouseDown={(event) => {
        // Keep focus in the search box while clicking inside the picker.
        if (event.target !== event.currentTarget.querySelector('input')) event.preventDefault();
      }}
    >
      <div className="mb-1 flex h-8 items-center gap-2 rounded border border-line bg-surface px-2 focus-within:border-accent">
        <Search size={14} className="shrink-0 text-muted" aria-hidden />
        <input
          ref={inputRef}
          autoFocus
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          onBlur={() => onPick(null)}
          onKeyDown={(event) => {
            const input = event.currentTarget;
            const atEnd =
              input.selectionStart === input.value.length &&
              input.selectionEnd === input.value.length;
            const item = flat[selected];
            if (event.key === 'Escape') onPick(null);
            else if (event.key === 'ArrowDown')
              setSelected((i) => Math.min(i + 1, flat.length - 1));
            else if (event.key === 'ArrowUp') setSelected((i) => Math.max(i - 1, 0));
            else if (event.key === 'Enter') choose(item, event.shiftKey ? 'context' : 'chip');
            else if (event.key === 'ArrowRight' && atEnd && item?.drillable && canBrowse)
              open(item);
            else if (
              (event.key === 'ArrowLeft' || event.key === 'Backspace') &&
              !input.value &&
              trail.length
            )
              back();
            else if (event.key === 'Tab' && event.shiftKey && trail.length) back();
            else if (event.key === 'Tab' && !event.shiftKey && item?.drillable && canBrowse)
              open(item);
            else if (event.key === 'Tab' && !trail.length && pills.length > 0)
              cyclePill(event.shiftKey ? -1 : 1);
            else if (event.key === 'Tab') {
              // Inside an app, Tab doesn't leave the picker.
            } else return;
            event.preventDefault();
          }}
          placeholder={
            level
              ? `Filter ${level.title}…`
              : current
                ? `Search ${current.label}, or pick below`
                : 'Search your apps, or paste a link'
          }
          aria-label="Search your apps"
          className="h-full min-w-0 flex-1 bg-transparent outline-none"
        />
        {loading && (
          <Loader2 size={14} className="shrink-0 animate-spin text-muted" aria-label="Searching" />
        )}
      </div>
      {pills.length > 0 && trail.length === 0 && (
        <div role="tablist" aria-label="Apps" className="mb-1 flex flex-wrap gap-1 px-0.5">
          {[{ key: null, label: 'All', catalogKey: null }, ...pills].map((p) => (
            <button
              key={p.key ?? 'all'}
              type="button"
              role="tab"
              aria-selected={pill === p.key}
              data-testid="smart-picker-pill"
              onClick={() => {
                setPill(p.key);
                setTrail([]);
                setSelected(0);
              }}
              className={cn(
                'flex h-6 items-center gap-1 rounded-full border px-2 text-xs',
                pill === p.key
                  ? 'border-accent bg-accent/10 text-fg'
                  : 'border-line text-muted hover:bg-hover',
              )}
            >
              {p.key && <AppIcon catalogKey={p.catalogKey} name={p.label} size={12} />}
              {p.label}
            </button>
          ))}
        </div>
      )}
      {crumbs.length > 0 && canBrowse && (
        <nav
          aria-label="Where you are"
          data-testid="smart-picker-trail"
          className="mb-1 flex min-w-0 flex-wrap items-center gap-0.5 px-1.5 text-xs text-muted"
        >
          <AppIcon
            catalogKey={current?.catalogKey ?? level?.catalogKey ?? null}
            name={appLabel!}
            size={12}
          />
          {crumbs.map((c, i) => (
            <span key={`${i}:${c}`} className="flex min-w-0 items-center gap-0.5">
              {i > 0 && <ChevronRight size={11} className="shrink-0 text-faint" aria-hidden />}
              <button
                type="button"
                data-testid="smart-picker-crumb"
                disabled={i === crumbs.length - 1}
                onClick={() => back(i)}
                className={cn(
                  'max-w-[9rem] truncate rounded px-1',
                  i === crumbs.length - 1 ? 'text-fg' : 'hover:bg-hover hover:text-fg',
                )}
              >
                {c}
              </button>
            </span>
          ))}
        </nav>
      )}
      <div
        ref={listRef}
        role="listbox"
        aria-label="Found in your apps"
        className="max-h-80 overflow-y-auto"
      >
        {!integrations && (
          <div className="px-2 py-1.5 text-muted">Connect apps in Settings → Integrations.</div>
        )}
        {integrations && !asking && (
          <div className="px-2 py-1.5 text-muted">
            {pills.length === 0
              ? 'No connected apps can search yet: connect one in Settings → Integrations.'
              : canBrowse
                ? 'Type to search your apps, paste a link, or pick an app (Tab) to browse it.'
                : 'Type to search your apps, or paste a link.'}
          </div>
        )}
        {asking && !loading && flat.length === 0 && (
          <div className="px-2 py-1.5 text-muted">
            {browsing
              ? level
                ? q
                  ? 'Nothing here by that name.'
                  : 'Nothing here.'
                : `Type to search ${current?.label ?? 'this app'}.`
              : isUrl(q)
                ? 'None of your apps knows this link.'
                : 'Nothing found.'}
          </div>
        )}
        {shown.groups.map((group) => (
          <div key={group.pluginId} role="group" aria-label={group.app}>
            {!level && (
              <div className="flex h-7 items-center gap-1.5 px-2 text-xs font-medium text-muted">
                <AppIcon catalogKey={group.catalogKey} name={group.app} size={12} />
                {group.app}
              </div>
            )}
            {group.items.map((item) => {
              index++;
              const at = index;
              const drill = canBrowse && item.drillable;
              return (
                <div
                  key={item.id}
                  role="option"
                  data-index={at}
                  aria-selected={at === selected}
                  data-testid="smart-picker-item"
                  data-drillable={drill || undefined}
                  onMouseEnter={() => setSelected(at)}
                  className={cn(
                    'flex w-full items-center gap-1 rounded-md pr-1',
                    at === selected && 'bg-hover',
                  )}
                >
                  <button
                    type="button"
                    tabIndex={-1}
                    onClick={(event) => choose(item, event.shiftKey ? 'context' : 'chip')}
                    className="flex min-w-0 flex-1 items-center gap-2 px-2 py-1 text-left"
                  >
                    <AppIcon catalogKey={item.catalogKey} name={item.app} size={16} />
                    <span className="flex min-w-0 flex-col">
                      <span className="truncate">{item.title}</span>
                      {item.subtitle && (
                        <span className="truncate text-xs text-muted">{item.subtitle}</span>
                      )}
                    </span>
                  </button>
                  {drill && (
                    <button
                      type="button"
                      tabIndex={-1}
                      aria-label={`Open ${item.title}`}
                      title="Open (→)"
                      data-testid="smart-picker-open"
                      onClick={() => open(item)}
                      className="flex size-6 shrink-0 items-center justify-center rounded text-muted hover:bg-active hover:text-fg"
                    >
                      <ChevronRight size={14} />
                    </button>
                  )}
                </div>
              );
            })}
          </div>
        ))}
        {shown.failed.length > 0 && (
          <div className="px-2 py-1 text-xs text-muted" data-testid="smart-picker-failed">
            Couldn’t {browsing ? 'open' : 'search'} {shown.failed.map((f) => f.app).join(', ')} just
            now.
          </div>
        )}
      </div>
      <div className="mt-1 flex items-center gap-3 border-t border-line px-2 pt-1 text-[11px] text-faint">
        <span>↑↓ choose</span>
        <span>↵ insert</span>
        {context && <span>⇧↵ add as AI context</span>}
        {anyDrillable && <span>→ open</span>}
        {trail.length > 0 ? <span>← back</span> : pills.length > 0 && <span>Tab app</span>}
        <span className="ml-auto flex items-center gap-1">
          <Link2 size={11} aria-hidden /> paste a link
        </span>
      </div>
    </div>
  );
}
