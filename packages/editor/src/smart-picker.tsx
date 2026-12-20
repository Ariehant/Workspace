import { computePosition, flip, offset, shift } from '@floating-ui/dom';
import { cn } from '@workspace/ui';
import { Link2, Loader2, Search } from 'lucide-react';
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { AppIcon } from './app-icon';
import type { AppChoice, AppFilter, AppGroup, AppItem, EditorServices } from './services';

export interface SmartPickerProps {
  services: EditorServices;
  anchor: DOMRect;
  /** What's typed already (after `@`, say). */
  initialQuery?: string;
  /** Offer "Add as AI context" (Shift+Enter) too. */
  context?: boolean;
  onPick(choice: AppChoice | null): void;
}

/** How long typing settles before the apps are asked. */
const DEBOUNCE_MS = 220;
const isUrl = (text: string) => /^https?:\/\/\S+$/i.test(text.trim());

type Found = { groups: AppGroup[]; failed: { app: string; message: string }[] };

/**
 * The connected-apps picker: a small popover at the caret, keyboard first. One search box,
 * pills to narrow it to one kind of app, results grouped by app showing only each thing's
 * logo, title and one line. ↑/↓ moves, Enter inserts a chip, Shift+Enter adds it as AI
 * context, Tab switches the pill, Esc closes. A pasted link an app owns becomes one result.
 */
export function SmartPicker({
  services,
  anchor,
  initialQuery = '',
  context,
  onPick,
}: SmartPickerProps) {
  const integrations = services.integrations;
  const ref = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const [query, setQuery] = useState(initialQuery);
  const [pill, setPill] = useState<string | null>(null);
  const [selected, setSelected] = useState(0);
  // The newest answer, and what it answered (a query and a pill).
  const [answer, setAnswer] = useState<{ key: string; found: Found } | null>(null);
  const pills: AppFilter[] = useMemo(() => integrations?.apps() ?? [], [integrations]);
  const filter = pills.find((p) => p.key === pill)?.filter;

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    void computePosition({ getBoundingClientRect: () => anchor }, el, {
      placement: 'bottom-start',
      middleware: [offset(6), flip(), shift({ padding: 8 })],
    }).then(({ x, y }) => Object.assign(el.style, { left: `${x}px`, top: `${y}px` }));
  }, [anchor]);

  const askKey = `${pill ?? ''}\n${query.trim()}`;
  const asking = !!integrations && query.trim().length >= 2;
  const found: Found =
    asking && answer?.key === askKey ? answer.found : (answer?.found ?? { groups: [], failed: [] });
  const shown: Found = asking ? found : { groups: [], failed: [] };
  const loading = asking && answer?.key !== askKey;

  // Ask the apps once typing settles; only the newest answer is shown.
  useEffect(() => {
    const q = query.trim();
    if (!integrations || q.length < 2) return;
    let live = true;
    const key = `${pill ?? ''}\n${q}`;
    const timer = setTimeout(() => {
      const work: Promise<Found> = isUrl(q)
        ? integrations.preview({ url: q }).then((p) =>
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
              : { groups: [], failed: [] },
          )
        : integrations.search(q, filter);
      void work
        .catch(() => ({ groups: [], failed: [{ app: 'Your apps', message: 'Search failed' }] }))
        .then((next) => {
          if (!live) return;
          setAnswer({ key, found: next });
          setSelected(0);
        });
    }, DEBOUNCE_MS);
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [integrations, query, filter, pill]);

  const flat: AppItem[] = shown.groups.flatMap((g) => g.items);

  useEffect(() => {
    listRef.current
      ?.querySelector(`[data-index="${selected}"]`)
      ?.scrollIntoView({ block: 'nearest' });
  }, [selected]);

  const choose = (item: AppItem | undefined, as: AppChoice['as']) => {
    if (item) onPick({ item, as: as === 'context' && context ? 'context' : 'chip' });
  };
  const cyclePill = (step: number) => {
    const keys = [null, ...pills.map((p) => p.key)];
    const at = keys.indexOf(pill);
    setPill(keys[(at + step + keys.length) % keys.length] ?? null);
    setSelected(0);
  };

  const q = query.trim();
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
          autoFocus
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          onBlur={() => onPick(null)}
          onKeyDown={(event) => {
            if (event.key === 'Escape') onPick(null);
            else if (event.key === 'ArrowDown')
              setSelected((i) => Math.min(i + 1, flat.length - 1));
            else if (event.key === 'ArrowUp') setSelected((i) => Math.max(i - 1, 0));
            else if (event.key === 'Enter')
              choose(flat[selected], event.shiftKey ? 'context' : 'chip');
            else if (event.key === 'Tab' && pills.length > 0) cyclePill(event.shiftKey ? -1 : 1);
            else return;
            event.preventDefault();
          }}
          placeholder="Search your apps, or paste a link"
          aria-label="Search your apps"
          className="h-full min-w-0 flex-1 bg-transparent outline-none"
        />
        {loading && (
          <Loader2 size={14} className="shrink-0 animate-spin text-muted" aria-label="Searching" />
        )}
      </div>
      {pills.length > 0 && (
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
      <div
        ref={listRef}
        role="listbox"
        aria-label="Found in your apps"
        className="max-h-80 overflow-y-auto"
      >
        {!integrations && (
          <div className="px-2 py-1.5 text-muted">Connect apps in Settings → Integrations.</div>
        )}
        {integrations && q.length < 2 && (
          <div className="px-2 py-1.5 text-muted">
            {pills.length === 0
              ? 'No connected apps can search yet: connect one in Settings → Integrations.'
              : 'Type to search your apps, or paste a link.'}
          </div>
        )}
        {integrations && q.length >= 2 && !loading && flat.length === 0 && (
          <div className="px-2 py-1.5 text-muted">
            {isUrl(q) ? 'None of your apps knows this link.' : 'Nothing found.'}
          </div>
        )}
        {shown.groups.map((group) => (
          <div key={group.pluginId} role="group" aria-label={group.app}>
            <div className="flex h-7 items-center gap-1.5 px-2 text-xs font-medium text-muted">
              <AppIcon catalogKey={group.catalogKey} name={group.app} size={12} />
              {group.app}
            </div>
            {group.items.map((item) => {
              index++;
              const at = index;
              return (
                <button
                  key={item.id}
                  type="button"
                  role="option"
                  data-index={at}
                  aria-selected={at === selected}
                  data-testid="smart-picker-item"
                  onMouseEnter={() => setSelected(at)}
                  onClick={(event) => choose(item, event.shiftKey ? 'context' : 'chip')}
                  className={cn(
                    'flex w-full items-center gap-2 rounded-md px-2 py-1 text-left',
                    at === selected && 'bg-hover',
                  )}
                >
                  <AppIcon catalogKey={item.catalogKey} name={item.app} size={16} />
                  <span className="flex min-w-0 flex-col">
                    <span className="truncate">{item.title}</span>
                    {item.subtitle && (
                      <span className="truncate text-xs text-muted">{item.subtitle}</span>
                    )}
                  </span>
                </button>
              );
            })}
          </div>
        ))}
        {shown.failed.length > 0 && (
          <div className="px-2 py-1 text-xs text-muted" data-testid="smart-picker-failed">
            Couldn’t search {shown.failed.map((f) => f.app).join(', ')} just now.
          </div>
        )}
      </div>
      <div className="mt-1 flex items-center gap-3 border-t border-line px-2 pt-1 text-[11px] text-faint">
        <span>↑↓ choose</span>
        <span>↵ insert</span>
        {context && <span>⇧↵ add as AI context</span>}
        {pills.length > 0 && <span>Tab app</span>}
        <span className="ml-auto flex items-center gap-1">
          <Link2 size={11} aria-hidden /> paste a link
        </span>
      </div>
    </div>
  );
}
