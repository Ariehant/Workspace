import {
  countWords,
  formatDay,
  formatPlainNumber,
  formatShortDay,
  type PageFont,
  type PageMeta,
  pageText,
} from '@workspace/core';
import {
  Menu,
  MenuContent,
  MenuItem,
  MenuRadioGroup,
  MenuRadioItem,
  MenuRadioTile,
  MenuSub,
  MenuSubContent,
  MenuSubTrigger,
  MenuSeparator,
  MenuTrigger,
  IconButton,
  cn,
} from '@workspace/ui';
import {
  ArrowUpLeft,
  BadgeCheck,
  Bell,
  Copy,
  Download,
  CornerUpRight,
  History,
  LayoutTemplate,
  Link2,
  Lock,
  MessageSquare,
  MoreHorizontal,
  PenLine,
  Presentation,
  Search,
  Plug,
  Trash2,
} from 'lucide-react';
import { useBacklinksMode, type BacklinksMode } from './backlinks';
import { useCommentsMode, type CommentsMode } from './comments';
import { useApp } from './context';
import { HistoryDialog } from './history-dialog';
import { can } from './platform';
import { useState } from 'react';
import type * as Y from 'yjs';
import { keyLabel } from './keys';

export interface PageMenuProps {
  page: PageMeta;
  /** The page's content doc, for the word count (null while loading). */
  pageDoc: Y.Doc | null;
  onOptions(
    options: Partial<Pick<PageMeta, 'font' | 'smallText' | 'fullWidth' | 'locked' | 'verified'>>,
  ): void;
  onDuplicate(): void;
  /** Omitted where pages can't be moved (database rows). */
  onMove?(): void;
  onCopyLink(): void;
  /** Search in this page and its sub-pages (Ctrl+Shift+F). */
  onSearchIn?(): void;
  /** Integrations connected to the page (a server workspace): opens Share → Connections. */
  onConnections?(): void;
  /** Omitted for database rows. */
  onSaveAsTemplate?(): void;
  /** Omitted for database rows. */
  onExport?(): void;
  onTrash(): void;
  /** Views over the last four weeks (a server workspace): read when the menu opens. */
  views?(): Promise<{ views: number; viewers: number }>;
  /** Following the page (a server workspace): read when the menu opens. */
  follow?: { get(): Promise<boolean>; set(on: boolean): Promise<void> };
  /** Suggest edits: on, and its toggle (null when it's always on: they may only comment). */
  suggest?: { on: boolean; toggle: (() => void) | null };
  /** The page has comments (not a database or its rows): how they show. */
  hasComments?: boolean;
  /** Present the page as slides (pages, not databases). */
  onPresent?(): void;
  /** The page can be verified (workspace pages, not database rows). */
  canVerify?: boolean;
}

/** How long a verification lasts, from the Verify menu (null: until removed). */
const VERIFY_FOR: { label: string; days: number | null }[] = [
  { label: 'For 1 week', days: 7 },
  { label: 'For 30 days', days: 30 },
  { label: 'For 90 days', days: 90 },
  { label: 'Indefinitely', days: null },
];

const FONTS: { font: PageFont; label: string; sample: string }[] = [
  { font: 'default', label: 'Default', sample: 'font-sans' },
  { font: 'serif', label: 'Serif', sample: 'font-serif' },
  { font: 'mono', label: 'Mono', sample: 'font-mono' },
];

function Toggle({ on }: { on: boolean }) {
  return (
    <span
      aria-hidden
      className={cn(
        'relative h-3.5 w-6 shrink-0 rounded-full transition-colors',
        on ? 'bg-accent' : 'bg-active',
      )}
    >
      <span
        className={cn(
          'absolute top-0.5 size-2.5 rounded-full bg-white transition-all',
          on ? 'left-3' : 'left-0.5',
        )}
      />
    </span>
  );
}

function timeAgo(ms: number, now: number): string {
  const minutes = Math.round((now - ms) / 60_000);
  if (minutes < 1) return 'just now';
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours} h ago`;
  return formatDay(new Date(ms), 'full');
}

/** The page's "…" menu: style, lock, duplicate, move, link, trash, and stats. */
export function PageMenu({
  page,
  pageDoc,
  onOptions,
  onDuplicate,
  onMove,
  onCopyLink,
  onSearchIn,
  onConnections,
  onSaveAsTemplate,
  onExport,
  onTrash,
  suggest,
  follow,
  views,
  hasComments = false,
  onPresent,
  canVerify = false,
}: PageMenuProps) {
  const [following, setFollowing] = useState<boolean | null>(null);
  const [seen, setSeen] = useState<{ views: number; viewers: number } | null>(null);
  // Computed when the menu opens rather than on every render of the page.
  const [stats, setStats] = useState<{ words: number; now: number } | null>(null);
  const [history, setHistory] = useState(false);
  const [backlinks, setBacklinks] = useBacklinksMode(page.id);
  const [commentsMode, setCommentsMode] = useCommentsMode(page.id);
  const { platform, user } = useApp();

  return (
    <>
      {history && pageDoc && (
        <HistoryDialog docId={page.id} pageDoc={pageDoc} onClose={() => setHistory(false)} />
      )}
      <Menu
        modal={false}
        onOpenChange={(open) => {
          setStats(
            open ? { words: pageDoc ? countWords(pageText(pageDoc)) : 0, now: Date.now() } : null,
          );
          if (open && follow) follow.get().then(setFollowing, () => setFollowing(null));
          if (open && views) views().then(setSeen, () => setSeen(null));
        }}
      >
        <MenuTrigger asChild>
          <IconButton label="Page options">
            <MoreHorizontal size={18} />
          </IconButton>
        </MenuTrigger>
        <MenuContent align="end" className="w-64" aria-label="Page options" data-testid="page-menu">
          <MenuRadioGroup
            value={page.font}
            onValueChange={(font) => onOptions({ font: font as PageFont })}
            className="grid grid-cols-3 gap-1 p-1"
            aria-label="Font"
          >
            {FONTS.map(({ font, label, sample }) => (
              <MenuRadioTile
                key={font}
                value={font}
                // Keep the menu open to compare fonts.
                onSelect={(e) => e.preventDefault()}
                className={cn(
                  'flex cursor-default flex-col items-center gap-0.5 rounded-md py-1.5 outline-none select-none',
                  'data-[highlighted]:bg-hover data-[state=checked]:text-accent',
                )}
              >
                <span aria-hidden className={cn('text-xl', sample)}>
                  Ag
                </span>
                <span className="text-xs text-muted">{label}</span>
              </MenuRadioTile>
            ))}
          </MenuRadioGroup>
          <MenuSeparator />
          <MenuItem
            onSelect={(e) => {
              e.preventDefault();
              onOptions({ smallText: !page.smallText });
            }}
          >
            <span className="flex-1">Small text</span>
            <Toggle on={page.smallText} />
          </MenuItem>
          <MenuItem
            onSelect={(e) => {
              e.preventDefault();
              onOptions({ fullWidth: !page.fullWidth });
            }}
          >
            <span className="flex-1">Full width</span>
            <Toggle on={page.fullWidth} />
          </MenuItem>
          <MenuItem
            icon={<Lock size={14} />}
            onSelect={(e) => {
              e.preventDefault();
              onOptions({ locked: !page.locked });
            }}
          >
            <span className="flex-1">Lock page</span>
            <Toggle on={page.locked} />
          </MenuItem>
          {canVerify && (
            <MenuSub>
              <MenuSubTrigger icon={<BadgeCheck size={14} />}>
                <span className="flex-1">{page.verified ? 'Verified' : 'Verify'}</span>
              </MenuSubTrigger>
              <MenuSubContent aria-label="Verify page">
                {VERIFY_FOR.map(({ label, days }) => (
                  <MenuItem
                    key={label}
                    onSelect={() => {
                      const at = Date.now();
                      onOptions({
                        verified: {
                          by: user.id,
                          at,
                          until: days === null ? null : at + days * 86_400_000,
                        },
                      });
                    }}
                  >
                    {label}
                    {days !== null && stats && (
                      <span className="ml-auto pl-4 text-xs text-muted">
                        {formatShortDay(new Date(stats.now + days * 86_400_000))}
                      </span>
                    )}
                  </MenuItem>
                ))}
                {page.verified && (
                  <>
                    <MenuSeparator />
                    <MenuItem onSelect={() => onOptions({ verified: null })}>
                      Remove verification
                    </MenuItem>
                  </>
                )}
              </MenuSubContent>
            </MenuSub>
          )}
          {follow && following !== null && (
            <MenuItem
              icon={<Bell size={14} />}
              onSelect={(e) => {
                e.preventDefault();
                const next = !following;
                setFollowing(next);
                follow.set(next).catch(() => setFollowing(!next));
              }}
            >
              <span className="flex-1">Follow page</span>
              <Toggle on={following} />
            </MenuItem>
          )}
          {suggest && (
            <MenuItem
              icon={<PenLine size={14} />}
              disabled={!suggest.toggle}
              onSelect={(e) => {
                e.preventDefault();
                suggest.toggle?.();
              }}
            >
              <span className="flex-1">Suggest edits</span>
              <Toggle on={suggest.on} />
            </MenuItem>
          )}
          {can(platform, 'backlinks') && (
            <MenuSub>
              <MenuSubTrigger icon={<ArrowUpLeft size={14} />}>
                <span className="flex-1">Show backlinks</span>
              </MenuSubTrigger>
              <MenuSubContent>
                <MenuRadioGroup
                  value={backlinks}
                  onValueChange={(mode) => setBacklinks(mode as BacklinksMode)}
                >
                  <MenuRadioItem value="expanded">Expanded</MenuRadioItem>
                  <MenuRadioItem value="popover">As a popover</MenuRadioItem>
                  <MenuRadioItem value="off">Off</MenuRadioItem>
                </MenuRadioGroup>
              </MenuSubContent>
            </MenuSub>
          )}
          {hasComments && (
            <MenuSub>
              <MenuSubTrigger icon={<MessageSquare size={14} />}>
                <span className="flex-1">Show comments</span>
              </MenuSubTrigger>
              <MenuSubContent>
                <MenuRadioGroup
                  value={commentsMode}
                  onValueChange={(mode) => setCommentsMode(mode as CommentsMode)}
                >
                  <MenuRadioItem value="show">On the page</MenuRadioItem>
                  <MenuRadioItem value="minimized">Minimized</MenuRadioItem>
                  <MenuRadioItem value="hidden">Hidden</MenuRadioItem>
                </MenuRadioGroup>
              </MenuSubContent>
            </MenuSub>
          )}
          {pageDoc && can(platform, 'history') && (
            <MenuItem icon={<History size={14} />} onSelect={() => setHistory(true)}>
              Page history
            </MenuItem>
          )}
          <MenuSeparator />
          <MenuItem icon={<Copy size={14} />} onSelect={onDuplicate}>
            Duplicate
          </MenuItem>
          {onMove && (
            <MenuItem icon={<CornerUpRight size={14} />} onSelect={onMove}>
              Move to
            </MenuItem>
          )}
          {onConnections && (
            <MenuItem
              icon={<Plug size={14} />}
              onSelect={onConnections}
              data-testid="page-menu-connections"
            >
              Connections
            </MenuItem>
          )}
          {onSearchIn && (
            <MenuItem
              icon={<Search size={14} />}
              onSelect={onSearchIn}
              data-testid="page-menu-search-in"
            >
              <span className="flex-1">Search in this page</span>
              <kbd className="font-sans text-xs text-faint">{keyLabel('Ctrl+Shift+F')}</kbd>
            </MenuItem>
          )}
          <MenuItem icon={<Link2 size={14} />} onSelect={onCopyLink}>
            Copy link
          </MenuItem>
          {onPresent && (
            <MenuItem icon={<Presentation size={14} />} onSelect={onPresent}>
              Present
            </MenuItem>
          )}
          {onExport && (
            <MenuItem icon={<Download size={14} />} onSelect={onExport}>
              Export…
            </MenuItem>
          )}
          {onSaveAsTemplate && (
            <MenuItem icon={<LayoutTemplate size={14} />} onSelect={onSaveAsTemplate}>
              Save as template
            </MenuItem>
          )}
          <MenuSeparator />
          <MenuItem icon={<Trash2 size={14} />} danger onSelect={onTrash}>
            Move to Trash
          </MenuItem>
          {stats && (
            <div className="mt-1 border-t border-line px-2 pt-1.5 pb-1 text-xs text-muted">
              <div data-testid="word-count">
                Word count: {formatPlainNumber(stats.words, { grouping: true })}
              </div>
              <div>Last edited {timeAgo(page.updatedAt, stats.now)}</div>
              {seen && (
                <div data-testid="page-views">
                  {formatPlainNumber(seen.views, { grouping: true })}{' '}
                  {seen.views === 1 ? 'view' : 'views'} · {seen.viewers}{' '}
                  {seen.viewers === 1 ? 'person' : 'people'} in 4 weeks
                </div>
              )}
            </div>
          )}
        </MenuContent>
      </Menu>
    </>
  );
}
