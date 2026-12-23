import {
  canEditTags,
  formatZoom,
  resolveDrop,
  togglePageTag,
  stepZoom,
  type DropZone,
  type PageId,
  type PageTreeNode,
  type PageTag,
  type PageTree,
} from '@workspace/core';
import type { Peer } from './presence';
import {
  filterSections,
  parseSidebarFilter,
  type SidebarFilter,
  type SidebarSection,
} from './sections';
import { TagDot, TagsDialog, useTags } from './tags';
import { rangeBetween } from './bulk';
import { PageIcon } from '@workspace/editor';
import {
  IconButton,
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
  type ThemePreference,
} from '@workspace/ui';
import {
  Archive,
  ArchiveRestore,
  ArrowLeftRight,
  Check,
  ChevronDown,
  LogOut,
  ChevronRight,
  CalendarDays,
  ChevronsLeft,
  ChevronsRight,
  CircleArrowUp,
  CircleUser,
  Copy,
  CornerUpRight,
  Download,
  FileInput,
  House,
  Contact,
  Info,
  Keyboard,
  Languages,
  SmilePlus,
  Compass,
  LayoutTemplate,
  ListChecks,
  MoreHorizontal,
  Settings,
  Palette,
  Plus,
  Search,
  SquarePen,
  Star,
  Tag,
  Tags,
  Table2,
  StarOff,
  Trash2,
  Users,
  RotateCcw,
  ZoomIn,
  ZoomOut,
  X,
  Lock,
} from 'lucide-react';
import {
  useEffect,
  useRef,
  useState,
  type DragEvent,
  type PointerEvent,
  type ReactNode,
} from 'react';
import type { AccountInfo, SyncInfo, ZoomPlatform } from './platform';
import { SyncIndicator } from './sync-settings';
import { Trash } from './trash';
import { onTreeKeyDown, useTreeTabStop } from './tree-keys';
import { keyLabel } from './keys';

export const SIDEBAR_WIDTH = { min: 200, max: 480, default: 240 } as const;

/** A page being dragged in the sidebar and where it would land. */
interface DragState {
  id: PageId;
  over: { id: PageId; zone: DropZone } | null;
}

export interface SidebarProps {
  workspace: PageTree;
  /** Teamspaces, Shared and Private (or just "Pages", for a workspace not on a server). */
  sections: SidebarSection[];
  favorites: readonly PageId[];
  /** What the pages part shows: all of it, Private, Shared, or the pages with a tag. */
  filter?: string;
  onFilterChange?(filter: SidebarFilter): void;
  width: number;
  currentPageId: PageId | null;
  expanded: ReadonlySet<PageId>;
  theme: ThemePreference;
  onSelect(id: PageId): void;
  onToggle(id: PageId): void;
  /** A new page: under `parentId`, or at the top of tree `tree` (default: Private). */
  onCreate(parentId: PageId | null, tree?: string): void;
  onTrash(id: PageId): void;
  onDuplicate(id: PageId): void;
  onMove(id: PageId): void;
  /** Several pages picked (Shift+click, then Ctrl+click too): what can be done to them all. */
  bulk?: {
    move(ids: PageId[]): void;
    duplicate(ids: PageId[]): void;
    trash(ids: PageId[]): void;
    tag(ids: PageId[], tagId: string): void;
  };
  /**
   * Drop `id` relative to `targetId`, or (`null`) at the end of tree `tree`'s top level.
   */
  onDrop(id: PageId, targetId: PageId | null, zone: DropZone, tree?: string): void;
  onToggleFavorite(id: PageId): void;
  onSearch(): void;
  onTemplates(): void;
  onImport(): void;
  onExportAll(): void;
  onBackup(): void;
  onRestore(): void;
  onResize(width: number): void;
  /** Shown over the page while closed (the mouse on the window's edge); onPin keeps it open. */
  peek?: boolean;
  onPin?(): void;
  fileUrl(id: string): string;
  onThemeChange(theme: ThemePreference): void;
  /** Open Settings (Ctrl+,). */
  onSettings?(): void;
  /** Settings → Language and region. */
  onRegion?(): void;
  /** Settings → Emoji (the workspace's custom emoji). */
  onEmoji?(): void;
  /** About Workspace (versions, updates). */
  onAbout?(): void;
  /** The keyboard shortcuts. */
  onShortcuts?(): void;
  /** A downloaded update, to restart into. */
  /**
   * A downloaded update. `note` says why the last install didn't happen (the .deb's password was
   * cancelled) or what installing asks for; it shows as the button's tooltip.
   */
  updateReady?: { version: string; onRestart(): void; failed?: boolean; note?: string };
  /** The app's zoom (hosts that have one), in the Appearance menu. */
  zoom?: ZoomPlatform;
  onCollapse(): void;
  /** Sync status (hosts that sync), and opening Settings → Sync. */
  sync?: SyncInfo | null;
  onSync?(): void;
  /** Sync now (a workspace that syncs with its server by hand). */
  onSyncNow?(): void;
  /** What the host can do (hides the rest). */
  can: { export: boolean; import: boolean; backup: boolean };
  account?: AccountInfo;
  /** The workspace is on a server: its members and the account's profile. */
  team?: { onMembers(): void; onProfile(): void };
  /** The inbox button (a server workspace), styled like the others here. */
  inbox?: (className: string) => ReactNode;
  /** May the person change this page (add inside, move, trash)? Default: yes. */
  canEdit?(id: PageId): boolean;
  /** Others viewing each page now (a dot by the page). */
  viewers?: ReadonlyMap<PageId, Peer[]>;
  /** A teamspace's icon, by scope (when the server has said). */
  icons?: ReadonlyMap<string, string>;
  /** End-to-end encrypted teamspaces (a lock by their name). */
  encrypted?: ReadonlySet<string>;
  /** Encrypted teamspaces this device has no key for yet. */
  waitingKeys?: ReadonlySet<string>;
  /** Teamspaces (a server workspace): make one, find others, a teamspace's menu. */
  teamspaces?: {
    onNew(): void;
    onBrowse(): void;
    onSettings(scopeId: string): void;
    onLeave(scopeId: string): void;
  };
  /** Show Home (recent pages, upcoming reminders). */
  onHome?(): void;
  /** Home is shown. */
  homeActive?: boolean;
  /** Show People (everyone in the workspace, and their pages). */
  onPeople?(): void;
  /** Meetings: upcoming events and meeting notes. */
  onMyTasks?(): void;
  myTasksActive?: boolean;
  onMeetings?(): void;
  meetingsActive?: boolean;
  /** People is shown. */
  peopleActive?: boolean;
}

export function Sidebar(props: SidebarProps) {
  const zoomFactor = useZoomFactor(props.zoom);
  const { workspace, sections, favorites, width, onCreate, onCollapse, onSelect, onSearch } = props;
  const { theme, onThemeChange, fileUrl, account } = props;
  const [drag, setDrag] = useState<DragState | null>(null);
  // Pages picked with Shift+click, then Ctrl+click too (the bulk bar acts on them); Esc lets
  // them go. Ctrl+click with nothing picked still opens a page in a new tab.
  const [picked, setPicked] = useState<ReadonlySet<PageId>>(new Set());
  const anchor = useRef<PageId | null>(null);
  const navRef = useRef<HTMLElement>(null);
  useEffect(() => {
    if (picked.size === 0) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setPicked(new Set());
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [picked]);
  const pick = (id: PageId, range: boolean) => {
    if (range && anchor.current && picked.size > 0) {
      // In the order shown (the sidebar's rows, top to bottom).
      const order = [
        ...new Set(
          [
            ...(navRef.current?.querySelectorAll<HTMLElement>('[role=treeitem][data-page-id]') ??
              []),
          ].map((el) => el.dataset.pageId!),
        ),
      ];
      setPicked(new Set([...picked, ...rangeBetween(order, anchor.current, id)]));
      return;
    }
    const next = new Set(picked);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    anchor.current = id;
    setPicked(next);
  };
  const pickedIds = [...picked].filter((id) => props.canEdit?.(id) ?? true);

  const nodes = new Map<PageId, PageTreeNode>();
  const index = (list: PageTreeNode[]) =>
    list.forEach((node) => {
      nodes.set(node.page.id, node);
      index(node.children);
    });
  for (const section of sections) index(section.nodes);
  const favoriteNodes = favorites
    .map((id) => nodes.get(id))
    .filter((node): node is PageTreeNode => node !== undefined);

  const tags = useTags(workspace);
  const tagsEditable = canEditTags(workspace);
  // The tags dialog: open (`applyTo`: a page to tag with a tag made there), or closed.
  const [tagsDialog, setTagsDialog] = useState<{ applyTo: PageId | null } | null>(null);
  const filter = parseSidebarFilter(
    props.filter,
    tags.map((t) => t.id),
  );
  const filterTag = filter.startsWith('tag:') ? tags.find((t) => `tag:${t.id}` === filter) : null;
  const shown = filterSections(sections, filter, filterTag?.name);
  const local = sections.some((s) => s.kind === 'local');

  const itemProps = {
    ...props,
    drag,
    setDrag,
    picked,
    onPick: props.bulk ? pick : undefined,
    onClearPicked: () => picked.size > 0 && setPicked(new Set()),
    tags,
    onNewTag: tagsEditable ? (id: PageId) => setTagsDialog({ applyTo: id }) : undefined,
  };
  const navButton =
    'mx-1 flex h-7 items-center gap-2 rounded-md px-2 text-sm text-muted hover:bg-hover';
  return (
    <nav
      ref={navRef}
      aria-label="Sidebar"
      style={{ width }}
      className="relative flex h-full shrink-0 flex-col border-r border-line bg-sidebar select-none"
    >
      <div className="group flex h-11 items-center gap-2 px-3">
        {props.peek ? (
          <IconButton
            label={keyLabel('Keep sidebar open (Ctrl+\\)')}
            size="sm"
            onClick={props.onPin}
          >
            <ChevronsRight size={16} />
          </IconButton>
        ) : (
          <IconButton label={keyLabel('Close sidebar (Ctrl+\\)')} size="sm" onClick={onCollapse}>
            <ChevronsLeft size={16} />
          </IconButton>
        )}
        <Menu>
          <MenuTrigger asChild>
            <button
              type="button"
              className="-mx-1 flex min-w-0 flex-1 items-center gap-2 rounded px-1 py-0.5 hover:bg-hover"
            >
              <span
                aria-hidden
                className="flex size-5 shrink-0 items-center justify-center rounded bg-active text-xs font-semibold"
              >
                W
              </span>
              <span className="truncate text-sm font-medium" data-testid="workspace-name">
                {account?.workspace ?? 'Workspace'}
              </span>
              {/* Named by what it shows, then what it does (WCAG 2.5.3). */}
              <span className="sr-only">, workspace menu</span>
            </button>
          </MenuTrigger>
          <MenuContent align="start" className="w-60">
            {account && (
              <>
                <div className="px-2 py-1.5 text-xs text-muted">
                  <div className="truncate font-medium text-fg">{account.name}</div>
                  <div className="truncate">{account.email}</div>
                </div>
                <MenuItem icon={<ArrowLeftRight size={14} />} onSelect={account.switchWorkspace}>
                  Switch workspace…
                </MenuItem>
                <MenuItem icon={<LogOut size={14} />} onSelect={account.signOut}>
                  Sign out
                </MenuItem>
              </>
            )}
            {props.team && (
              <>
                <MenuItem icon={<Users size={14} />} onSelect={props.team.onMembers}>
                  Members…
                </MenuItem>
                <MenuItem icon={<CircleUser size={14} />} onSelect={props.team.onProfile}>
                  Your profile…
                </MenuItem>
                <MenuSeparator />
              </>
            )}
            {props.onSettings && (
              <MenuItem icon={<Settings size={14} />} onSelect={props.onSettings}>
                <span className="flex-1">Settings…</span>
                <span className="pl-4 text-xs text-muted">{keyLabel('Ctrl+,')}</span>
              </MenuItem>
            )}
            {props.onRegion && (
              <MenuItem icon={<Languages size={14} />} onSelect={props.onRegion}>
                Language and region…
              </MenuItem>
            )}
            {props.onEmoji && (
              <MenuItem icon={<SmilePlus size={14} />} onSelect={props.onEmoji}>
                Emoji…
              </MenuItem>
            )}
            {props.can.export && (
              <MenuItem icon={<Download size={14} />} onSelect={props.onExportAll}>
                Export all workspace content…
              </MenuItem>
            )}
            {props.onShortcuts && (
              <MenuItem icon={<Keyboard size={14} />} onSelect={props.onShortcuts}>
                Keyboard shortcuts
              </MenuItem>
            )}
            {props.onAbout && (
              <MenuItem icon={<Info size={14} />} onSelect={props.onAbout}>
                About Workspace
              </MenuItem>
            )}
            {props.can.backup && (
              <>
                <MenuSeparator />
                <MenuItem icon={<Archive size={14} />} onSelect={props.onBackup}>
                  Back up workspace…
                </MenuItem>
                <MenuItem icon={<ArchiveRestore size={14} />} onSelect={props.onRestore}>
                  Restore from backup…
                </MenuItem>
              </>
            )}
          </MenuContent>
        </Menu>
      </div>

      <button type="button" onClick={onSearch} className={navButton}>
        <Search size={16} />
        <span className="flex-1 text-left">Search</span>
        <kbd className="font-sans text-xs text-faint">{keyLabel('Ctrl+K')}</kbd>
      </button>
      {props.onHome && (
        <button
          type="button"
          onClick={props.onHome}
          aria-current={props.homeActive ? 'page' : undefined}
          className={cn(navButton, props.homeActive && 'bg-active text-fg')}
        >
          <House size={16} />
          Home
        </button>
      )}
      {props.onMyTasks && (
        <button
          type="button"
          onClick={props.onMyTasks}
          aria-current={props.myTasksActive ? 'page' : undefined}
          className={cn(navButton, props.myTasksActive && 'bg-active text-fg')}
          data-testid="sidebar-my-tasks"
        >
          <ListChecks size={16} />
          My tasks
        </button>
      )}
      {props.onMeetings && (
        <button
          type="button"
          onClick={props.onMeetings}
          aria-current={props.meetingsActive ? 'page' : undefined}
          className={cn(navButton, props.meetingsActive && 'bg-active text-fg')}
        >
          <CalendarDays size={16} />
          Meetings
        </button>
      )}
      {props.onPeople && (
        <button
          type="button"
          onClick={props.onPeople}
          aria-current={props.peopleActive ? 'page' : undefined}
          className={cn(navButton, props.peopleActive && 'bg-active text-fg')}
        >
          <Contact size={16} />
          People
        </button>
      )}
      {props.inbox?.(navButton)}
      <button type="button" onClick={() => onCreate(null)} className={navButton}>
        <SquarePen size={16} />
        New page
      </button>

      <div className="mt-4 flex flex-1 flex-col overflow-y-auto px-1 pb-4">
        {favoriteNodes.length > 0 && (
          <section className="mb-4">
            <div className="flex h-7 items-center px-2 text-xs font-medium text-muted">
              Favorites
            </div>
            <PageTreeList
              label="Favorites"
              expanded={props.expanded}
              onToggle={props.onToggle}
              onSelect={onSelect}
            >
              {favoriteNodes.map((node) => (
                <TreeItem
                  key={node.page.id}
                  node={node}
                  depth={0}
                  draggableRows={false}
                  {...itemProps}
                />
              ))}
            </PageTreeList>
          </section>
        )}
        <SidebarFilterMenu
          filter={filter}
          tags={tags}
          local={local}
          filterTag={filterTag ?? null}
          onChange={(f) => props.onFilterChange?.(f)}
          onEditTags={tagsEditable ? () => setTagsDialog({ applyTo: null }) : undefined}
        />
        {props.teamspaces &&
          filter === 'all' &&
          sections.some((s) => s.kind === 'teamspace' || s.kind === 'private') && (
            <div className="group flex h-7 items-center px-2 text-xs font-medium text-muted">
              <span className="flex-1">Teamspaces</span>
              <IconButton
                label="Browse teamspaces"
                size="sm"
                className="opacity-0 group-hover:opacity-100 focus-within:opacity-100"
                onClick={props.teamspaces.onBrowse}
              >
                <Compass size={14} />
              </IconButton>
              <IconButton
                label="New teamspace"
                size="sm"
                className="opacity-0 group-hover:opacity-100 focus-within:opacity-100"
                onClick={props.teamspaces.onNew}
              >
                <Plus size={14} />
              </IconButton>
            </div>
          )}
        {shown.map((section, i) => (
          <Section
            key={section.id}
            section={section}
            last={i === shown.length - 1}
            {...itemProps}
          />
        ))}
        {shown.length === 0 && (
          <p data-testid="sidebar-filter-empty" className="px-2 text-sm text-faint">
            {filter === 'shared' ? 'No pages are shared with you.' : 'No pages here.'}
          </p>
        )}
      </div>
      {tagsDialog && (
        <TagsDialog
          workspace={workspace}
          applyTo={tagsDialog.applyTo}
          onClose={() => setTagsDialog(null)}
        />
      )}

      {props.bulk && picked.size > 0 && (
        <BulkBar
          count={picked.size}
          editable={pickedIds.length}
          tags={tags}
          onMove={() => props.bulk!.move(pickedIds)}
          onDuplicate={() => props.bulk!.duplicate(pickedIds)}
          onTag={(tagId) => props.bulk!.tag(pickedIds, tagId)}
          onTrash={() => {
            props.bulk!.trash(pickedIds);
            setPicked(new Set());
          }}
          onClear={() => setPicked(new Set())}
        />
      )}
      <div className="border-t border-line p-1">
        {props.updateReady && (
          <button
            type="button"
            onClick={props.updateReady.onRestart}
            title={props.updateReady.note}
            data-testid="update-ready"
            className="flex h-7 w-full items-center gap-2 rounded-md px-2 text-sm font-medium text-accent hover:bg-hover"
          >
            <CircleArrowUp size={16} />
            <span className="min-w-0 flex-1 truncate text-left">
              {props.updateReady.failed
                ? `Try the update to ${props.updateReady.version} again`
                : `Restart to update to ${props.updateReady.version}`}
            </span>
          </button>
        )}
        {props.sync && props.onSync && (
          <SyncIndicator info={props.sync} onOpen={props.onSync} onSyncNow={props.onSyncNow} />
        )}
        {props.team && (
          <button
            type="button"
            onClick={props.team.onMembers}
            className="flex h-7 w-full items-center gap-2 rounded-md px-2 text-sm text-muted hover:bg-hover"
          >
            <Users size={16} />
            Members
          </button>
        )}
        <button
          type="button"
          onClick={props.onTemplates}
          className="flex h-7 w-full items-center gap-2 rounded-md px-2 text-sm text-muted hover:bg-hover"
        >
          <LayoutTemplate size={16} />
          Templates
        </button>
        {props.can.import && (
          <button
            type="button"
            onClick={props.onImport}
            data-testid="sidebar-import"
            className="flex h-7 w-full items-center gap-2 rounded-md px-2 text-sm text-muted hover:bg-hover"
          >
            <FileInput size={16} />
            Import
          </button>
        )}
        <Trash workspace={workspace} fileUrl={fileUrl} onOpen={onSelect}>
          <button
            type="button"
            className="flex h-7 w-full items-center gap-2 rounded-md px-2 text-sm text-muted hover:bg-hover"
          >
            <Trash2 size={16} />
            Trash
          </button>
        </Trash>
        <Menu>
          <MenuTrigger asChild>
            <button
              type="button"
              className="flex h-7 w-full items-center gap-2 rounded-md px-2 text-sm text-muted hover:bg-hover"
            >
              <Palette size={16} />
              Appearance
            </button>
          </MenuTrigger>
          <MenuContent side="top">
            <MenuRadioGroup
              value={theme}
              onValueChange={(value) => onThemeChange(value as ThemePreference)}
            >
              <MenuRadioItem value="system">Use system setting</MenuRadioItem>
              <MenuRadioItem value="light">Light</MenuRadioItem>
              <MenuRadioItem value="dark">Dark</MenuRadioItem>
            </MenuRadioGroup>
            {props.zoom && zoomFactor !== null && (
              <ZoomItems zoom={props.zoom} factor={zoomFactor} />
            )}
          </MenuContent>
        </Menu>
      </div>
      <ResizeHandle width={width} onResize={props.onResize} />
    </nav>
  );
}

/**
 * The app's zoom, followed while the sidebar is shown (null until known). Kept here rather
 * than in the Appearance menu, which would show 100% for a moment each time it opens.
 */
export function useZoomFactor(zoom: ZoomPlatform | undefined): number | null {
  const [factor, setFactor] = useState<number | null>(null);
  useEffect(() => {
    if (!zoom) return;
    let live = true;
    // A change heard first is newer.
    void zoom.get().then((f) => live && setFactor((current) => current ?? f));
    const off = zoom.onChange(setFactor);
    return () => {
      live = false;
      off();
    };
  }, [zoom]);
  return factor;
}

/** Zoom in the Appearance menu: the level, and in, out and back to 100% (the menu stays open). */
function ZoomItems({ zoom, factor }: { zoom: ZoomPlatform; factor: number }) {
  const keepOpen = (change: () => void) => (event: Event) => {
    event.preventDefault();
    change();
  };
  const shortcut = (keys: string) => (
    <span className="ml-auto pl-4 text-xs text-muted">{keyLabel(keys)}</span>
  );
  return (
    <>
      <MenuSeparator />
      <div className="flex h-7 items-center px-2 text-xs text-muted">
        Zoom
        <span className="ml-auto tabular-nums" data-testid="zoom-level">
          {formatZoom(factor)}
        </span>
      </div>
      <MenuItem
        icon={<ZoomIn size={14} />}
        onSelect={keepOpen(() => zoom.set(stepZoom(factor, 'in')))}
      >
        Zoom in{shortcut('Ctrl+=')}
      </MenuItem>
      <MenuItem
        icon={<ZoomOut size={14} />}
        onSelect={keepOpen(() => zoom.set(stepZoom(factor, 'out')))}
      >
        Zoom out{shortcut('Ctrl+-')}
      </MenuItem>
      <MenuItem
        icon={<RotateCcw size={14} />}
        disabled={factor === 1}
        onSelect={keepOpen(() => zoom.set(1))}
        className="data-[disabled]:text-muted"
      >
        Actual size{shortcut('Ctrl+0')}
      </MenuItem>
    </>
  );
}

interface SectionProps extends SidebarProps {
  /** Pages picked for the bulk bar. */
  picked: ReadonlySet<PageId>;
  /** Shift+click (`range`), or Ctrl+click while picking (toggle); missing where pages can't be picked. */
  onPick?(id: PageId, range: boolean): void;
  onClearPicked(): void;
  section: SidebarSection;
  /** The last section takes the rest of the height (a big drop target). */
  last: boolean;
  drag: DragState | null;
  setDrag(drag: DragState | null): void;
  /** The workspace's tags (a page's Tags menu). */
  tags: PageTag[];
  /** Make a tag and put it on this page; missing for someone who can't make tags. */
  onNewTag?(id: PageId): void;
}

/** One sidebar section: its header (add a page, a teamspace's menu) and its pages. */
function Section(props: SectionProps) {
  const { section, last, drag, setDrag, onCreate, onDrop, teamspaces } = props;
  const [overEnd, setOverEnd] = useState(false);
  const teamspace = section.kind === 'teamspace' && section.scope && teamspaces;
  return (
    <section
      data-testid={`sidebar-section-${section.kind}`}
      className={cn(
        'flex flex-col',
        last ? 'flex-1' : 'mb-3',
        section.kind === 'teamspace' && 'pl-1',
      )}
    >
      <div className="group flex h-7 items-center px-2 text-xs font-medium text-muted">
        <span className="flex-1 truncate">
          {section.scope && props.icons?.get(section.scope) && (
            <span className="mr-1.5" aria-hidden>
              {props.icons.get(section.scope)}
            </span>
          )}
          {section.title}
          {section.scope && props.encrypted?.has(section.scope) && (
            <Lock
              size={11}
              data-testid="sidebar-e2e-lock"
              aria-label="End-to-end encrypted"
              className="ml-1 inline align-[-1px]"
            />
          )}
        </span>
        {teamspace && (
          <Menu>
            <MenuTrigger asChild>
              <IconButton
                label={`${section.title} options`}
                size="sm"
                className="opacity-0 group-hover:opacity-100 focus-within:opacity-100"
              >
                <MoreHorizontal size={14} />
              </IconButton>
            </MenuTrigger>
            <MenuContent>
              <MenuItem
                icon={<Settings size={14} />}
                onSelect={() => teamspace.onSettings(section.scope!)}
              >
                Teamspace settings…
              </MenuItem>
              <MenuItem
                icon={<LogOut size={14} />}
                onSelect={() => teamspace.onLeave(section.scope!)}
              >
                Leave teamspace
              </MenuItem>
            </MenuContent>
          </Menu>
        )}
        {section.addTo && (
          <IconButton
            label={section.kind === 'local' ? 'Add a page' : `Add a page to ${section.title}`}
            size="sm"
            className="opacity-0 group-hover:opacity-100 focus-within:opacity-100"
            onClick={() => onCreate(null, section.addTo!)}
          >
            <Plus size={14} />
          </IconButton>
        )}
      </div>
      {section.scope && props.waitingKeys?.has(section.scope) && (
        <p data-testid="sidebar-e2e-waiting" className="px-2 pb-1 text-xs text-faint">
          Waiting for a teammate’s device to share this teamspace’s key.
        </p>
      )}
      <PageTreeList
        label={section.title}
        expanded={props.expanded}
        onToggle={props.onToggle}
        onSelect={props.onSelect}
      >
        {section.nodes.map((node) => (
          <TreeItem
            key={node.page.id}
            node={node}
            depth={0}
            draggableRows={section.kind !== 'tag'}
            {...props}
            drag={drag}
            setDrag={setDrag}
          />
        ))}
      </PageTreeList>
      {section.nodes.length === 0 && (
        <p className="px-2 py-1 text-sm text-faint">
          {section.kind === 'local'
            ? 'No pages yet'
            : section.kind === 'tag'
              ? 'No pages with this tag'
              : 'No pages inside'}
        </p>
      )}
      {/* Dropping below a section's pages moves a page to the end of its top level. */}
      {section.addTo && (
        <div
          data-testid={
            section.kind === 'local' ? 'sidebar-drop-end' : `sidebar-drop-end-${section.id}`
          }
          className={cn(
            'border-t-2 border-transparent',
            last ? 'min-h-8 flex-1' : 'h-2',
            overEnd && 'border-accent',
          )}
          onDragOver={(event) => {
            if (!drag) return;
            event.preventDefault();
            setOverEnd(true);
            if (drag.over) setDrag({ ...drag, over: null });
          }}
          onDragLeave={() => setOverEnd(false)}
          onDrop={(event) => {
            event.preventDefault();
            setOverEnd(false);
            if (drag) onDrop(drag.id, null, 'after', section.addTo!);
            setDrag(null);
          }}
        />
      )}
    </section>
  );
}

/** Drag the sidebar's right edge to resize it; double-click resets the width. */
function ResizeHandle({ width, onResize }: { width: number; onResize(width: number): void }) {
  const start = useRef<{ x: number; width: number } | null>(null);
  const clamp = (w: number) =>
    Math.round(Math.max(SIDEBAR_WIDTH.min, Math.min(SIDEBAR_WIDTH.max, w)));
  return (
    <div
      role="separator"
      aria-orientation="vertical"
      aria-label="Resize sidebar"
      aria-valuenow={width}
      aria-valuemin={SIDEBAR_WIDTH.min}
      aria-valuemax={SIDEBAR_WIDTH.max}
      data-testid="sidebar-resize"
      className="absolute inset-y-0 -right-1 z-10 w-2 cursor-col-resize hover:bg-accent/30 active:bg-accent/50"
      onPointerDown={(event: PointerEvent) => {
        event.preventDefault();
        event.currentTarget.setPointerCapture(event.pointerId);
        start.current = { x: event.clientX, width };
      }}
      onPointerMove={(event: PointerEvent) => {
        if (start.current) onResize(clamp(start.current.width + event.clientX - start.current.x));
      }}
      onPointerUp={() => (start.current = null)}
      onDoubleClick={() => onResize(SIDEBAR_WIDTH.default)}
    />
  );
}

interface TreeItemProps extends SidebarProps {
  /** Pages picked for the bulk bar. */
  picked: ReadonlySet<PageId>;
  /** Shift+click (`range`), or Ctrl+click while picking (toggle); missing where pages can't be picked. */
  onPick?(id: PageId, range: boolean): void;
  onClearPicked(): void;
  node: PageTreeNode;
  depth: number;
  /** Rows in the page tree can be dragged (favorites can't). */
  draggableRows: boolean;
  drag: DragState | null;
  setDrag(drag: DragState | null): void;
  /** The workspace's tags (a page's Tags menu). */
  tags: PageTag[];
  /** Make a tag and put it on this page; missing for someone who can't make tags. */
  onNewTag?(id: PageId): void;
}

const AUTO_EXPAND_MS = 600;

/** A tree of pages, usable from the keyboard (see `tree-keys.ts`). */
function PageTreeList(props: {
  label: string;
  expanded: ReadonlySet<PageId>;
  onToggle(id: PageId): void;
  onSelect(id: PageId): void;
  children: ReactNode;
}) {
  const ref = useRef<HTMLUListElement>(null);
  useTreeTabStop(ref);
  return (
    <ul
      ref={ref}
      role="tree"
      aria-label={props.label}
      onKeyDown={(event) =>
        onTreeKeyDown(event, {
          isExpanded: (id) => props.expanded.has(id),
          toggle: props.onToggle,
          open: props.onSelect,
        })
      }
    >
      {props.children}
    </ul>
  );
}

/** Which part of a row the pointer is over: top quarter, bottom quarter or middle. */
function zoneAt(event: DragEvent<HTMLElement>): DropZone {
  const rect = event.currentTarget.getBoundingClientRect();
  const y = (event.clientY - rect.top) / rect.height;
  return y < 0.25 ? 'before' : y > 0.75 ? 'after' : 'inside';
}

function TreeItem(props: TreeItemProps) {
  const {
    node,
    depth,
    currentPageId,
    expanded,
    onSelect,
    onToggle,
    onCreate,
    onTrash,
    onDuplicate,
    onMove,
    onDrop,
    onToggleFavorite,
    favorites,
    fileUrl,
    workspace,
    draggableRows,
    drag,
    setDrag,
  } = props;
  const { page, children } = node;
  const editable = props.canEdit?.(page.id) ?? true;
  const isOpen = expanded.has(page.id);
  const isCurrent = page.id === currentPageId;
  const isFavorite = favorites.includes(page.id);
  const isPicked = props.picked.has(page.id);
  const over = draggableRows && drag?.over?.id === page.id ? drag.over.zone : null;

  // Hovering a dragged page over a collapsed one opens it, so it can be dropped deeper.
  useEffect(() => {
    if (over !== 'inside' || isOpen) return;
    const timer = setTimeout(() => onToggle(page.id), AUTO_EXPAND_MS);
    return () => clearTimeout(timer);
  }, [over, isOpen, onToggle, page.id]);

  const dragProps =
    draggableRows && editable
      ? {
          draggable: true,
          onDragStart: (event: DragEvent<HTMLDivElement>) => {
            event.dataTransfer.effectAllowed = 'move';
            event.dataTransfer.setData('text/plain', page.title || 'Untitled');
            setDrag({ id: page.id, over: null });
          },
          onDragEnd: () => setDrag(null),
          onDragOver: (event: DragEvent<HTMLDivElement>) => {
            if (!drag) return;
            const zone = zoneAt(event);
            if (!resolveDrop(workspace, drag.id, page.id, zone)) return;
            event.preventDefault();
            event.stopPropagation();
            event.dataTransfer.dropEffect = 'move';
            if (drag.over?.id !== page.id || drag.over.zone !== zone) {
              setDrag({ ...drag, over: { id: page.id, zone } });
            }
          },
          onDrop: (event: DragEvent<HTMLDivElement>) => {
            event.preventDefault();
            event.stopPropagation();
            if (drag) onDrop(drag.id, page.id, zoneAt(event));
            setDrag(null);
          },
        }
      : {};

  return (
    <li
      role="treeitem"
      aria-expanded={isOpen}
      aria-selected={isCurrent}
      data-page-id={page.id}
      tabIndex={-1}
      // The focus ring goes on the row, not around the page's children too.
      className="outline-none [&:focus-visible>div]:ring-2 [&:focus-visible>div]:ring-accent"
    >
      <div
        data-testid="sidebar-row"
        data-drop={over ?? undefined}
        className={cn(
          'group relative flex h-7 cursor-pointer items-center gap-1 rounded-md pr-1 text-sm',
          isCurrent ? 'bg-active font-medium text-fg' : 'text-muted hover:bg-hover',
          isPicked && 'bg-accent/15 text-fg ring-1 ring-accent/40',
          drag?.id === page.id && draggableRows && 'opacity-50',
          over === 'inside' && 'bg-accent/20 ring-1 ring-accent',
        )}
        style={{ paddingLeft: 8 + depth * 12 }}
        data-picked={isPicked || undefined}
        onClick={(event) => {
          // Shift+click picks (a range from the last one picked); once some are picked,
          // Ctrl+click adds or removes one. Otherwise Ctrl+click opens a new tab, as before.
          const toggle = (event.ctrlKey || event.metaKey) && props.picked.size > 0;
          if (props.onPick && (event.shiftKey || toggle)) {
            event.preventDefault();
            props.onPick(page.id, event.shiftKey);
            return;
          }
          props.onClearPicked();
          onSelect(page.id);
        }}
        {...dragProps}
      >
        {(over === 'before' || over === 'after') && (
          <span
            aria-hidden
            className={cn(
              'pointer-events-none absolute right-1 h-0.5 rounded bg-accent',
              over === 'before' ? '-top-px' : '-bottom-px',
            )}
            style={{ left: 8 + depth * 12 }}
          />
        )}
        <span className="relative flex size-5 shrink-0 items-center justify-center">
          <span className="flex items-center justify-center group-hover:invisible">
            {page.kind === 'database' && !page.icon ? (
              <Table2 size={16} aria-label="Database" />
            ) : (
              <PageIcon icon={page.icon} size={16} fileUrl={fileUrl} />
            )}
          </span>
          <IconButton
            label={isOpen ? 'Collapse' : 'Expand'}
            size="sm"
            className="invisible absolute inset-0 group-hover:visible"
            onClick={(event) => {
              event.stopPropagation();
              onToggle(page.id);
            }}
          >
            <ChevronRight size={14} className={cn('transition-transform', isOpen && 'rotate-90')} />
          </IconButton>
        </span>
        <span className="flex-1 truncate" data-testid="sidebar-page-title">
          {page.title || 'Untitled'}
        </span>
        {props.viewers?.get(page.id)?.length ? (
          <span
            data-testid="page-viewers"
            title={`${props.viewers
              .get(page.id)!
              .map((p) => p.state.user.name)
              .join(', ')} viewing`}
            className="mr-1 flex shrink-0 -space-x-0.5 group-hover:hidden"
          >
            {props.viewers
              .get(page.id)!
              .slice(0, 3)
              .map(({ state }) => (
                <span
                  key={state.user.id}
                  className="size-1.5 rounded-full ring-1 ring-sidebar"
                  style={{ backgroundColor: state.user.color }}
                />
              ))}
          </span>
        ) : null}
        <span className="flex items-center opacity-0 group-hover:opacity-100 focus-within:opacity-100">
          <Menu>
            <MenuTrigger asChild>
              <IconButton
                label="Delete, duplicate, and more…"
                size="sm"
                onClick={(e) => e.stopPropagation()}
              >
                <MoreHorizontal size={14} />
              </IconButton>
            </MenuTrigger>
            <MenuContent onClick={(e) => e.stopPropagation()}>
              <MenuItem
                icon={isFavorite ? <StarOff size={14} /> : <Star size={14} />}
                onSelect={() => onToggleFavorite(page.id)}
              >
                {isFavorite ? 'Remove from Favorites' : 'Add to Favorites'}
              </MenuItem>
              {editable && (props.tags.length > 0 || props.onNewTag) && (
                <MenuSub>
                  <MenuSubTrigger icon={<Tag size={14} />}>Tags</MenuSubTrigger>
                  <MenuSubContent data-testid="page-tags-menu" onClick={(e) => e.stopPropagation()}>
                    {props.tags.map((tag) => {
                      const on = page.tags?.includes(tag.id) ?? false;
                      return (
                        <MenuItem
                          key={tag.id}
                          role="menuitemcheckbox"
                          aria-checked={on}
                          icon={<TagDot color={tag.color} />}
                          // Stays open, to put on (or take off) several.
                          onSelect={(event) => {
                            event.preventDefault();
                            togglePageTag(workspace, page.id, tag.id, page.tags ?? []);
                          }}
                        >
                          <span className="flex-1 truncate">{tag.name}</span>
                          {on && <Check size={14} className="text-muted" />}
                        </MenuItem>
                      );
                    })}
                    {props.onNewTag && (
                      <>
                        {props.tags.length > 0 && <MenuSeparator />}
                        <MenuItem
                          icon={<Plus size={14} />}
                          onSelect={() => props.onNewTag!(page.id)}
                        >
                          New tag…
                        </MenuItem>
                      </>
                    )}
                  </MenuSubContent>
                </MenuSub>
              )}
              {editable && (
                <>
                  <MenuSeparator />
                  <MenuItem icon={<Copy size={14} />} onSelect={() => onDuplicate(page.id)}>
                    Duplicate
                  </MenuItem>
                  <MenuItem icon={<CornerUpRight size={14} />} onSelect={() => onMove(page.id)}>
                    Move to
                  </MenuItem>
                  <MenuSeparator />
                  <MenuItem icon={<Trash2 size={14} />} danger onSelect={() => onTrash(page.id)}>
                    Move to Trash
                  </MenuItem>
                </>
              )}
            </MenuContent>
          </Menu>
          {editable && (
            <IconButton
              label="Add a page inside"
              size="sm"
              onClick={(event) => {
                event.stopPropagation();
                onCreate(page.id);
              }}
            >
              <Plus size={14} />
            </IconButton>
          )}
        </span>
      </div>
      {isOpen && (
        <ul role="group">
          {children.map((child) => (
            <TreeItem key={child.page.id} {...props} node={child} depth={depth + 1} />
          ))}
          {children.length === 0 && (
            <li
              className="h-7 text-sm leading-7 text-faint"
              style={{ paddingLeft: 8 + (depth + 1) * 12 + 24 }}
            >
              No pages inside
            </li>
          )}
        </ul>
      )}
    </li>
  );
}

/**
 * The filter above the pages: all of them, only Private, only Shared (on a server), or the pages
 * with one tag; and, for people who may, making and editing tags.
 */
function SidebarFilterMenu(props: {
  filter: SidebarFilter;
  tags: PageTag[];
  /** A workspace not on a server (no Private or Shared). */
  local: boolean;
  filterTag: PageTag | null;
  onChange(filter: SidebarFilter): void;
  onEditTags?(): void;
}) {
  const { filter, tags, local, filterTag } = props;
  // Nothing to choose: a workspace on this computer, with no tags, for someone who can't add one.
  if (local && tags.length === 0 && !props.onEditTags) return null;
  const label =
    filter === 'private'
      ? 'Private'
      : filter === 'shared'
        ? 'Shared'
        : filterTag
          ? filterTag.name
          : 'All pages';
  return (
    <div className="flex h-7 items-center px-1">
      <Menu>
        <MenuTrigger asChild>
          <button
            type="button"
            data-testid="sidebar-filter"
            className="flex min-w-0 items-center gap-1.5 rounded-md px-1 py-0.5 text-xs font-medium text-muted hover:bg-hover"
          >
            {filterTag ? <TagDot color={filterTag.color} /> : <Tags size={13} />}
            <span className="truncate">{label}</span>
            <span className="sr-only">, show pages</span>
            <ChevronDown size={12} />
          </button>
        </MenuTrigger>
        <MenuContent align="start" className="w-56" data-testid="sidebar-filter-menu">
          <MenuRadioGroup
            value={filter}
            onValueChange={(value) => props.onChange(value as SidebarFilter)}
          >
            <MenuRadioItem value="all">All pages</MenuRadioItem>
            {!local && (
              <>
                <MenuRadioItem value="private">Private</MenuRadioItem>
                <MenuRadioItem value="shared">Shared</MenuRadioItem>
              </>
            )}
            {tags.length > 0 && <MenuSeparator />}
            {tags.map((tag) => (
              <MenuRadioItem key={tag.id} value={`tag:${tag.id}`}>
                <TagDot color={tag.color} />
                <span className="truncate">{tag.name}</span>
              </MenuRadioItem>
            ))}
          </MenuRadioGroup>
          {props.onEditTags && (
            <>
              <MenuSeparator />
              <MenuItem icon={<Tags size={14} />} onSelect={props.onEditTags}>
                {tags.length > 0 ? 'Edit tags…' : 'New tag…'}
              </MenuItem>
            </>
          )}
        </MenuContent>
      </Menu>
    </div>
  );
}

/** What can be done to the picked pages: move, tag, duplicate, trash. */
function BulkBar(props: {
  count: number;
  /** How many of them the person may change. */
  editable: number;
  tags: PageTag[];
  onMove(): void;
  onDuplicate(): void;
  onTag(tagId: string): void;
  onTrash(): void;
  onClear(): void;
}) {
  const none = props.editable === 0;
  const button =
    'flex h-7 items-center gap-1 rounded-md px-1.5 text-xs text-muted hover:bg-hover hover:text-fg disabled:opacity-40';
  return (
    <div
      role="toolbar"
      aria-label="Picked pages"
      data-testid="bulk-bar"
      className="mx-1 mb-1 flex flex-wrap items-center gap-0.5 rounded-lg border border-line bg-surface p-1 shadow-sm"
    >
      <div className="flex basis-full items-center">
        <span className="flex-1 px-1.5 text-xs font-medium" data-testid="bulk-count">
          {props.count} selected
        </span>
        <IconButton label="Clear selection (Esc)" size="sm" onClick={props.onClear}>
          <X size={14} />
        </IconButton>
      </div>
      <button type="button" className={button} disabled={none} onClick={props.onMove}>
        <CornerUpRight size={14} /> Move
      </button>
      {props.tags.length > 0 && (
        <Menu>
          <MenuTrigger asChild>
            <button type="button" className={button} disabled={none}>
              <Tag size={14} /> Tag
            </button>
          </MenuTrigger>
          <MenuContent data-testid="bulk-tags-menu">
            {props.tags.map((tag) => (
              <MenuItem
                key={tag.id}
                icon={<TagDot color={tag.color} />}
                onSelect={() => props.onTag(tag.id)}
              >
                {tag.name}
              </MenuItem>
            ))}
          </MenuContent>
        </Menu>
      )}
      <button type="button" className={button} disabled={none} onClick={props.onDuplicate}>
        <Copy size={14} /> Duplicate
      </button>
      <button
        type="button"
        className={cn(button, 'hover:text-danger')}
        disabled={none}
        onClick={props.onTrash}
      >
        <Trash2 size={14} /> Trash
      </button>
    </div>
  );
}
