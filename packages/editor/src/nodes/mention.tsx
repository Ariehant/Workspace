import { PageIcon } from '../page-icon';
import { Node, mergeAttributes } from '@tiptap/core';
import { PluginKey } from '@tiptap/pm/state';
import { NodeViewWrapper, ReactNodeViewRenderer, type ReactNodeViewProps } from '@tiptap/react';
import Suggestion, { exitSuggestion } from '@tiptap/suggestion';
import { formatDate, parseDate, reminderTime, toIsoDate } from '@workspace/core';
import { Avatar, cn } from '@workspace/ui';
import { AlarmClock, ArrowUpRight, CalendarDays, ChevronRight, Globe } from 'lucide-react';
import { computePosition, flip, offset, shift } from '@floating-ui/dom';
import {
  forwardRef,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import { createPortal } from 'react-dom';
import { AppIcon } from '../app-icon';
import {
  useEditorServices,
  usePageRef,
  usePersonRef,
  type AppFilter,
  type AppItem,
  type AppPreview,
  type EditorServices,
  type PageRef,
  type PersonRef,
} from '../services';
import {
  floatingList,
  type SuggestionListHandle,
  type SuggestionListProps,
} from '../suggestions/floating';
import { ItemList } from '../suggestions/item-list';

export type MentionItem =
  | { kind: 'page'; page: PageRef }
  | { kind: 'person'; person: PersonRef }
  | { kind: 'date'; date: string; reminder: boolean }
  | { kind: 'app'; item: AppItem }
  /** `@github ›`: open the picker on that app, to drill down into it. */
  | { kind: 'browse'; filter: AppFilter };

const MAX_PAGES = 8;
const MAX_PEOPLE = 5;
/** Found in the person's apps, under "From your apps" (once 2 characters are typed). */
const MAX_APP_ITEMS = 6;
const APP_SEARCH_DEBOUNCE_MS = 200;
const APP_SEARCH_WAIT_MS = 2500;

/** A found thing from an app as a chip: its logo and title, a hover card, a click opens it. */
export function appChip(item: AppItem) {
  return {
    type: 'mention',
    attrs: {
      kind: 'app',
      url: item.url,
      title: item.title,
      app: item.app,
      catalogKey: item.catalogKey,
      itemType: item.type,
      itemId: item.id,
      subtitle: item.subtitle,
      // Drilled to: where it is (`GitHub › AReX-Drone › Branches › main`) and what it's in.
      path: item.path?.length ? item.path.join(PATH_SEPARATOR) : null,
      parent: item.parent ?? null,
    },
  };
}

const PATH_SEPARATOR = ' › ';
/** A short "parent › title" label for a chip, when the parent is short enough to help. */
const MAX_PARENT_CHARS = 24;

/** Recent answers per query, so typing back and forth doesn't ask the apps again. */
const appSearches = new Map<string, Promise<AppItem[]>>();

/**
 * The `@` list with things from the person's apps added (after the people, pages and
 * dates): asked once typing settles, given a moment, and left out if the apps are slow.
 */
export async function mentionItemsWithApps(
  query: string,
  services: EditorServices | null,
  now = new Date(),
): Promise<MentionItem[]> {
  const q = query.trim();
  const integrations = services?.integrations;
  const local = [...mentionItems(query, services, now), ...browseItems(q, integrations)];
  if (!integrations || q.length < 2 || /^remind\b/i.test(q)) return local;
  let found = appSearches.get(q);
  if (!found) {
    await new Promise((r) => setTimeout(r, APP_SEARCH_DEBOUNCE_MS));
    found = appSearches.get(q);
  }
  if (!found) {
    found = integrations
      .search(q)
      .then((r) => r.groups.flatMap((g) => g.items).slice(0, MAX_APP_ITEMS))
      .catch(() => []);
    appSearches.set(q, found);
    if (appSearches.size > 50) appSearches.delete(appSearches.keys().next().value!);
    setTimeout(() => appSearches.delete(q), 60_000);
  }
  const items = await Promise.race([
    found,
    new Promise<AppItem[]>((r) => setTimeout(() => r([]), APP_SEARCH_WAIT_MS)),
  ]);
  return [...local, ...items.map((item) => ({ kind: 'app' as const, item }))];
}

/** The connected apps whose name starts with what's typed, to drill into (`@git` → GitHub ›). */
function browseItems(q: string, integrations: EditorServices['integrations']): MentionItem[] {
  if (!integrations?.browse || !q || q.length > 30) return [];
  const words = q.toLowerCase();
  return integrations
    .apps()
    .filter((f) => f.label.toLowerCase().startsWith(words))
    .slice(0, 3)
    .map((filter) => ({ kind: 'browse' as const, filter }));
}

/**
 * Dates a (possibly unfinished) query could mean: the exact parse, or completions
 * of "in N days/weeks" while it is being typed ("in", "in 2", "in 2 w").
 */
export function dateCandidates(q: string, now = new Date()): Date[] {
  const exact = q ? parseDate(q, now) : null;
  if (exact) return [exact];
  const m = /^in(?:\s+(\d{1,3})?)?(?:\s+([a-z]*))?$/.exec(q);
  if (!m) return [];
  const n = m[1] ? Number(m[1]) : 1;
  const unit = m[2] ?? '';
  return ['days', 'weeks']
    .filter((u) => u.startsWith(unit))
    .map((u) => parseDate(`in ${n} ${u}`, now))
    .filter((d): d is Date => d !== null);
}

/**
 * Suggestions for "@query": the date or reminder it parses as, then matching people
 * (the workspace's members), then matching pages.
 */
export function mentionItems(
  query: string,
  services: (Pick<EditorServices, 'listPages'> & Partial<Pick<EditorServices, 'people'>>) | null,
  now = new Date(),
): MentionItem[] {
  const q = query.trim().toLowerCase();
  const items: MentionItem[] = [];

  const remind = /^remind(?: me)?\b\s*(.*)$/.exec(q);
  if (remind) {
    const rest = remind[1] ?? '';
    const dates = rest
      ? dateCandidates(rest, now)
      : [parseDate('today', now)!, parseDate('tomorrow', now)!];
    for (const d of dates) items.push({ kind: 'date', date: toIsoDate(d), reminder: true });
    return items;
  }

  const dates = dateCandidates(q, now);
  for (const d of dates) items.push({ kind: 'date', date: toIsoDate(d), reminder: false });
  if (!q) {
    items.push({ kind: 'date', date: toIsoDate(parseDate('today', now)!), reminder: false });
    items.push({ kind: 'date', date: toIsoDate(parseDate('tomorrow', now)!), reminder: true });
  }

  const people = (services?.people?.list() ?? [])
    // "ada", "love" and "ada lo" all find Ada Lovelace.
    .filter((p) => {
      const name = p.name.toLowerCase();
      return name.startsWith(q) || name.split(/\s+/).some((word) => word.startsWith(q));
    })
    .slice(0, MAX_PEOPLE);
  for (const person of people) items.push({ kind: 'person', person });

  const pages = (services?.listPages() ?? [])
    .filter((p) => !p.inTrash && (p.title || 'untitled').toLowerCase().includes(q))
    .slice(0, MAX_PAGES);
  for (const page of pages) items.push({ kind: 'page', page });
  return items;
}

export function mentionItemLabel(item: MentionItem, now = new Date()): string {
  if (item.kind === 'page') return item.page.title || 'Untitled';
  if (item.kind === 'person') return item.person.name || 'Someone';
  if (item.kind === 'app') return item.item.title;
  if (item.kind === 'browse') return item.filter.label;
  const day = formatDate(item.date, now);
  if (!item.reminder) return day;
  return day === 'Today' || day === 'Tomorrow'
    ? `Remind me ${day.toLowerCase()}`
    : `Remind me on ${day}`;
}

const MentionList = forwardRef<SuggestionListHandle<MentionItem>, SuggestionListProps<MentionItem>>(
  function MentionList({ items, command, loading }, ref) {
    const fileUrl = useEditorServices().fileUrl;
    return (
      <ItemList<MentionItem>
        ref={ref}
        items={items}
        loading={loading}
        command={command}
        label="Mention"
        emptyText="No people, pages or dates found"
        keyOf={(item) =>
          item.kind === 'page'
            ? item.page.id
            : item.kind === 'person'
              ? `person:${item.person.id}`
              : item.kind === 'app'
                ? `app:${item.item.id}`
                : item.kind === 'browse'
                  ? `browse:${item.filter.key}`
                  : `${item.date}:${item.reminder}`
        }
        sectionOf={(item) =>
          item.kind === 'page'
            ? 'Pages'
            : item.kind === 'person'
              ? 'People'
              : item.kind === 'app'
                ? 'From your apps'
                : item.kind === 'browse'
                  ? 'Browse an app'
                  : item.reminder
                    ? 'Reminder'
                    : 'Date'
        }
        renderItem={(item) => (
          <>
            <span className="flex size-5 items-center justify-center text-muted">
              {item.kind === 'app' ? (
                <AppIcon catalogKey={item.item.catalogKey} name={item.item.app} size={16} />
              ) : item.kind === 'browse' ? (
                <AppIcon catalogKey={item.filter.catalogKey} name={item.filter.label} size={16} />
              ) : item.kind === 'page' ? (
                <PageIcon icon={item.page.icon} size={16} fileUrl={fileUrl} />
              ) : item.kind === 'person' ? (
                <Avatar name={item.person.name} src={item.person.avatar} id={item.person.id} />
              ) : item.reminder ? (
                <AlarmClock size={16} />
              ) : (
                <CalendarDays size={16} />
              )}
            </span>
            <span className="truncate">{mentionItemLabel(item)}</span>
            {item.kind === 'browse' && (
              <ChevronRight size={14} className="text-muted" aria-label="Open" />
            )}
            {item.kind === 'app' && item.item.subtitle && (
              <span className="ml-auto max-w-[45%] truncate pl-2 text-xs text-muted">
                {item.item.subtitle}
              </span>
            )}
          </>
        )}
      />
    );
  },
);

// --- The inline node -----------------------------------------------------------------

const MINUTE = 60_000;

function subscribeMinute(onChange: () => void): () => void {
  const timer = setInterval(onChange, MINUTE / 4);
  return () => clearInterval(timer);
}

/**
 * The current time, rounded down to the minute, re-rendering as it changes. Keeps
 * "Today"/"Tomorrow" labels and overdue reminders right as time passes.
 */
function useMinute(): number {
  return useSyncExternalStore(subscribeMinute, () => Math.floor(Date.now() / MINUTE) * MINUTE);
}

/** A web link's host, or null when it isn't one. */
export function linkHost(url: unknown): string | null {
  if (typeof url !== 'string' || !/^https?:\/\//i.test(url)) return null;
  try {
    return new URL(url).hostname.replace(/^www\./, '');
  } catch {
    return null;
  }
}

/**
 * A web link as a mention: the site's icon and the page's title. A new one (no title yet)
 * looks them up, once, where it can be edited.
 */
function LinkMention({ node, updateAttributes, editor, selected }: ReactNodeViewProps) {
  const services = useEditorServices();
  const url = node.attrs.url as string | null;
  const title = node.attrs.title as string | null;
  const icon = node.attrs.icon as string | null;
  const host = linkHost(url);
  const editable = editor.isEditable;
  useEffect(() => {
    if (title || !url || !host || !editable) return;
    let live = true;
    void services
      .linkPreview(url)
      .catch(() => null)
      .then((preview) => {
        if (!live) return;
        updateAttributes({
          title: preview?.title || preview?.siteName || host,
          icon: preview?.icon && /^https:\/\//.test(preview.icon) ? preview.icon : null,
        });
      });
    return () => {
      live = false;
    };
  }, [title, url, host, editable, services, updateAttributes]);
  return (
    <NodeViewWrapper
      as="span"
      className={cn('ws-mention', selected && 'is-selected')}
      data-testid="mention"
    >
      <a
        href={host ? url! : undefined}
        target="_blank"
        rel="noopener noreferrer"
        title={url ?? undefined}
        className="ws-mention-page ws-mention-link"
      >
        <span className="ws-mention-icon">
          {icon ? (
            <img src={icon} alt="" width={14} height={14} className="rounded-sm" />
          ) : (
            <Globe size={14} aria-hidden className="text-muted" />
          )}
        </span>
        {host && title && title !== host && <span className="text-muted">{host}</span>}
        <span className="ws-mention-title">{title || host || url || 'Link'}</span>
      </a>
    </NodeViewWrapper>
  );
}

/** A found thing's hover card: what it is, which app, and a few words of it. */
function AppCard({
  anchor,
  attrs,
  preview,
}: {
  anchor: HTMLElement;
  attrs: {
    title: string;
    app: string;
    catalogKey: string | null;
    subtitle: string;
    url: string | null;
    path?: string;
  };
  preview: AppPreview | null | 'loading';
}) {
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    void computePosition(anchor, el, {
      placement: 'bottom-start',
      middleware: [offset(6), flip(), shift({ padding: 8 })],
    }).then(({ x, y }) => Object.assign(el.style, { left: `${x}px`, top: `${y}px` }));
  }, [anchor, preview]);
  const host = linkHost(attrs.url);
  return createPortal(
    <div
      ref={ref}
      role="tooltip"
      data-testid="app-card"
      className="ws-floating w-72 rounded-lg bg-menu p-3 text-sm text-fg shadow-menu"
    >
      <div className="flex items-start gap-2">
        <span className="mt-0.5">
          <AppIcon catalogKey={attrs.catalogKey} name={attrs.app} size={16} />
        </span>
        <div className="min-w-0">
          <div className="font-medium leading-snug">{attrs.title}</div>
          <div className="truncate text-xs text-muted">{attrs.subtitle || attrs.app}</div>
        </div>
      </div>
      {attrs.path && (
        <div className="mt-2 text-[11px] leading-snug text-muted" data-testid="app-card-path">
          {attrs.path}
        </div>
      )}
      {preview === 'loading' ? (
        <div className="mt-2 h-8 animate-pulse rounded bg-hover" />
      ) : preview?.snippet ? (
        <p className="mt-2 line-clamp-4 text-xs text-muted">{preview.snippet}</p>
      ) : null}
      {host && <div className="mt-2 truncate text-[11px] text-faint">{host} · click to open</div>}
    </div>,
    document.body,
  );
}

/**
 * Something from a connected app, as a chip: its logo and title. Hovering shows a card (read
 * with the person's own connection), clicking opens it in the app. A pasted link (no title
 * yet) asks its app what it is, once, where it can be edited.
 */
function AppMention({ node, editor, selected, getPos }: ReactNodeViewProps) {
  const services = useEditorServices();
  // What its app said it is: not a step of its own in the history (Undo after a paste goes
  // straight back to the plain link).
  const quietly = useCallback(
    (changed: Record<string, unknown>) => {
      const pos = getPos();
      if (typeof pos !== 'number') return;
      editor
        .chain()
        .setMeta('addToHistory', false)
        .command(({ tr }) => {
          const current = tr.doc.nodeAt(pos);
          if (current?.type.name !== 'mention') return false;
          tr.setNodeMarkup(pos, undefined, { ...current.attrs, ...changed });
          return true;
        })
        .run();
    },
    [editor, getPos],
  );
  const attrs = {
    url: node.attrs.url as string | null,
    title: (node.attrs.title as string | null) ?? '',
    app: (node.attrs.app as string | null) ?? '',
    catalogKey: node.attrs.catalogKey as string | null,
    subtitle: (node.attrs.subtitle as string | null) ?? '',
    path: (node.attrs.path as string | null) ?? '',
  };
  const parent = (node.attrs.parent as string | null) ?? '';
  const itemId = node.attrs.itemId as string | null;
  const editable = editor.isEditable;
  // The chip while the pointer rests on it (where its card goes).
  const [hover, setHover] = useState<HTMLElement | null>(null);
  const [preview, setPreview] = useState<AppPreview | null | 'loading'>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    if (attrs.title || !attrs.url || !editable || !services.integrations) return;
    let live = true;
    void services.integrations
      .preview({ url: attrs.url })
      .catch(() => null)
      .then((found) => {
        if (!live) return;
        if (found) {
          quietly(appChip(found.item).attrs);
          setPreview(found);
        } else {
          // No app knows it after all: a plain link mention.
          quietly({ kind: 'link' });
        }
      });
    return () => {
      live = false;
    };
  }, [attrs.title, attrs.url, editable, services, quietly]);

  useEffect(() => {
    if (!hover || preview !== 'loading' || !services.integrations) return;
    let live = true;
    void services.integrations
      .preview(itemId ? { id: itemId } : { url: attrs.url! })
      .catch(() => null)
      .then((p) => live && setPreview(p));
    return () => {
      live = false;
    };
  }, [hover, preview, itemId, attrs.url, services]);

  useEffect(
    () => () => {
      if (timer.current) clearTimeout(timer.current);
    },
    [],
  );

  const host = linkHost(attrs.url);
  return (
    <NodeViewWrapper
      as="span"
      className={cn('ws-mention', selected && 'is-selected')}
      data-testid="mention"
      data-kind="app"
    >
      <a
        href={host ? attrs.url! : undefined}
        target="_blank"
        rel="noopener noreferrer"
        className="ws-mention-page ws-mention-link"
        data-testid="app-chip"
        onMouseEnter={(event) => {
          const el = event.currentTarget;
          timer.current = setTimeout(() => {
            setHover(el);
            // Read once, the first time it's hovered.
            if (preview === null && (itemId || attrs.url)) setPreview('loading');
          }, 350);
        }}
        onMouseLeave={() => {
          if (timer.current) clearTimeout(timer.current);
          setHover(null);
        }}
      >
        <span className="ws-mention-icon">
          <AppIcon catalogKey={attrs.catalogKey} name={attrs.app || host || '?'} size={14} />
        </span>
        <span className="ws-mention-title">
          {parent && attrs.title && parent.length <= MAX_PARENT_CHARS && (
            <span className="text-muted" data-testid="app-chip-parent">
              {parent}
              {PATH_SEPARATOR}
            </span>
          )}
          {attrs.title || host || 'Link'}
        </span>
      </a>
      {hover && attrs.title && <AppCard anchor={hover} attrs={attrs} preview={preview} />}
    </NodeViewWrapper>
  );
}

function MentionView(props: ReactNodeViewProps) {
  const { node, updateAttributes, editor, selected } = props;
  const services = useEditorServices();
  // `user` is how the API wrote people before (Phase 6).
  const kind = (node.attrs.kind === 'user' ? 'person' : node.attrs.kind) as
    'page' | 'person' | 'date' | 'link' | 'app';
  const pageId = node.attrs.pageId as string | null;
  const page = usePageRef(kind === 'page' ? pageId : null);
  const userId = node.attrs.userId as string | null;
  const person = usePersonRef(kind === 'person' ? userId : null);
  const dateInput = useRef<HTMLInputElement>(null);
  const now = useMinute();

  if (kind === 'link') return <LinkMention {...props} />;
  if (kind === 'app') return <AppMention {...props} />;
  if (kind === 'page') {
    const missing = !page || page.inTrash;
    return (
      <NodeViewWrapper
        as="span"
        className={cn('ws-mention', selected && 'is-selected')}
        data-testid="mention"
      >
        <span
          role="link"
          onClick={() => pageId && !page?.inTrash && services.navigate(pageId)}
          className={cn('ws-mention-page', missing && 'text-faint')}
        >
          <span className="ws-mention-icon">
            <PageIcon icon={page?.icon ?? null} size={14} fileUrl={services.fileUrl} />
            <ArrowUpRight size={8} strokeWidth={3} className="ws-mention-arrow" />
          </span>
          <span className="ws-mention-title">
            {!page
              ? (services.missingPage ?? 'Deleted page')
              : page.inTrash
                ? 'Deleted page'
                : page.title || 'Untitled'}
          </span>
        </span>
      </NodeViewWrapper>
    );
  }

  if (kind === 'person') {
    return (
      <NodeViewWrapper
        as="span"
        className={cn('ws-mention', selected && 'is-selected')}
        data-testid="mention"
      >
        <span className="ws-mention-person" data-user-id={userId ?? undefined}>
          @{person?.name || 'Unknown person'}
        </span>
      </NodeViewWrapper>
    );
  }

  const date = node.attrs.date as string;
  const reminder = Boolean(node.attrs.reminder);
  const due = reminderTime(date);
  const overdue = reminder && due !== null && due < now;
  return (
    <NodeViewWrapper
      as="span"
      className={cn('ws-mention', selected && 'is-selected')}
      data-testid="mention"
    >
      <span
        role="button"
        title={reminder ? `Reminder at 9:00 on ${date}` : date}
        className={cn('ws-mention-date', overdue && 'text-danger')}
        onClick={() => editor.isEditable && dateInput.current?.showPicker()}
      >
        @{formatDate(date, new Date(now))}
        {reminder && (
          <AlarmClock size={13} aria-label="Reminder" className="ml-0.5 inline align-[-2px]" />
        )}
      </span>
      <input
        ref={dateInput}
        type="date"
        tabIndex={-1}
        aria-label="Change date"
        value={date}
        onChange={(event) => event.target.value && updateAttributes({ date: event.target.value })}
        className="pointer-events-none absolute size-0 opacity-0"
      />
    </NodeViewWrapper>
  );
}

export const mentionKey = new PluginKey('mention');

const label = (attrs: Record<string, unknown>) =>
  attrs.kind === 'date'
    ? `@${String(attrs.date)}`
    : attrs.kind === 'person' || attrs.kind === 'user'
      ? '@person'
      : attrs.kind === 'link'
        ? String(attrs.url ?? '')
        : attrs.kind === 'app'
          ? String(attrs.title || attrs.url || '')
          : '@page';

/**
 * Inline @-mention of a page (live title, click to open), a person (a member of the
 * workspace, by id; the name stays current), a date, optionally a reminder (the
 * main process notifies at 9:00 on that day), a web link (its site's icon and title), or
 * something from a connected app (its logo and title, a hover card).
 */
export const Mention = Node.create({
  name: 'mention',
  group: 'inline',
  inline: true,
  atom: true,
  selectable: true,

  addAttributes() {
    const attr = (name: string, html: string, fallback: unknown = null) => ({
      default: fallback,
      parseHTML: (el: HTMLElement) => {
        const v = el.getAttribute(`data-${html}`);
        return v === null ? fallback : typeof fallback === 'boolean' ? v === 'true' : v;
      },
      renderHTML: (attrs: Record<string, unknown>) =>
        attrs[name] === null || attrs[name] === undefined
          ? {}
          : { [`data-${html}`]: String(attrs[name]) },
    });
    return {
      kind: attr('kind', 'kind', 'page'),
      pageId: attr('pageId', 'page-id'),
      userId: attr('userId', 'user-id'),
      date: attr('date', 'date'),
      reminder: attr('reminder', 'reminder', false),
      // A link mention: the address, and the page's title and icon as looked up.
      url: attr('url', 'url'),
      title: attr('title', 'title'),
      icon: attr('icon', 'icon'),
      // Something from a connected app: which app, what it is, and the server's id for it.
      app: attr('app', 'app'),
      catalogKey: attr('catalogKey', 'catalog-key'),
      itemType: attr('itemType', 'item-type'),
      itemId: attr('itemId', 'item-id'),
      subtitle: attr('subtitle', 'subtitle'),
      // Drilled to: where it is in its app, and the thing it is in.
      path: attr('path', 'path'),
      parent: attr('parent', 'parent'),
    };
  },

  parseHTML() {
    return [{ tag: 'span[data-type="mention"]' }];
  },

  renderHTML({ HTMLAttributes, node }) {
    return ['span', mergeAttributes(HTMLAttributes, { 'data-type': 'mention' }), label(node.attrs)];
  },

  renderText({ node }) {
    return label(node.attrs);
  },

  addNodeView() {
    return ReactNodeViewRenderer(MentionView, { as: 'span' });
  },

  addProseMirrorPlugins() {
    const editor = this.editor;
    return [
      Suggestion<MentionItem, MentionItem>({
        editor,
        pluginKey: mentionKey,
        char: '@',
        allowSpaces: true,
        allow: ({ editor: e }) => !e.isActive('codeBlock'),
        items: ({ query }) =>
          mentionItemsWithApps(query, editor.storage.uiBridge.ref.current.services),
        command: ({ editor: e, range, props: item }) => {
          if (item.kind === 'browse') {
            // `@github`: open the picker on GitHub's first level; the chosen thing goes here.
            e.chain().focus().deleteRange(range).run();
            const { left, top, bottom } = e.view.coordsAtPos(e.state.selection.from);
            const bridge = editor.storage.uiBridge.ref.current;
            void bridge
              .pickApp?.(new DOMRect(left, top, 1, bottom - top), {
                pill: item.filter.key,
                context: true,
              })
              .then((chosen) => {
                if (chosen?.as !== 'chip') return;
                e.chain()
                  .focus()
                  .insertContent([appChip(chosen.item), { type: 'text', text: ' ' }])
                  .run();
              });
            return;
          }
          if (item.kind === 'app') {
            e.chain()
              .focus()
              .insertContentAt(range, [appChip(item.item), { type: 'text', text: ' ' }])
              .run();
            return;
          }
          const attrs =
            item.kind === 'page'
              ? { kind: 'page', pageId: item.page.id }
              : item.kind === 'person'
                ? { kind: 'person', userId: item.person.id }
                : {
                    kind: 'date',
                    date: item.date,
                    reminder: item.reminder,
                    userId: item.reminder
                      ? (editor.storage.uiBridge.ref.current.services?.people.me ?? null)
                      : null,
                  };
          e.chain()
            .focus()
            .insertContentAt(range, [
              { type: 'mention', attrs },
              { type: 'text', text: ' ' },
            ])
            .run();
        },
        render: floatingList<MentionItem>(MentionList, {
          testId: 'mention-menu',
          shouldExit: (props) => props.items.length === 0 && /\s\S*\s$|.{30,}/.test(props.query),
          exit: (props) => exitSuggestion(props.editor.view, mentionKey),
        }),
      }),
    ];
  },
});
