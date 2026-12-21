import {
  deletePagePermanently,
  getAncestorIds,
  getPage,
  restorePage,
  trashedPages,
  type PageId,
  type PageTree,
} from '@workspace/core';
import { PageIcon } from '@workspace/editor';
import {
  Button,
  Dialog,
  DialogContent,
  IconButton,
  Popover,
  PopoverContent,
  PopoverTrigger,
} from '@workspace/ui';
import { deleteRow, restoreRow } from '@workspace/database';
import { Trash2, Undo2 } from 'lucide-react';
import { useEffect, useState, type ReactNode } from 'react';
import { useApp } from './context';
import { useRegistryVersion } from './database/hooks';

/** A trashed page or database row. */
interface TrashItem {
  id: string;
  title: string;
  icon: string | null;
  trashedAt: number;
  /** Where it was: the parent page or the database. */
  parentTitle: string | null;
  restore(): void;
  remove(): void;
}

export interface TrashProps {
  workspace: PageTree;
  fileUrl(id: string): string;
  onOpen(id: PageId): void;
  children: ReactNode;
}

/** Trash popover: find, open, restore or permanently delete trashed pages. */
export function Trash({ workspace, fileUrl, onOpen, children }: TrashProps) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  // One page to delete, or every picked one ('picked').
  const [confirming, setConfirming] = useState<PageId | 'picked' | null>(null);
  // Picked with their checkboxes: restored or deleted together.
  const [picked, setPicked] = useState<ReadonlySet<string>>(new Set());
  const { databases } = useApp();
  useRegistryVersion();

  // Trashed rows live in their databases: load them all while the trash is open.
  useEffect(() => {
    if (open) void databases.loadAll();
  }, [open, databases]);

  const items: TrashItem[] = [
    ...trashedPages(workspace).map((page) => {
      const parent = getAncestorIds(workspace, page.id)[0];
      return {
        id: page.id,
        title: page.title,
        icon: page.icon,
        trashedAt: page.trashedAt!,
        parentTitle: parent ? getPage(workspace, parent)?.title || 'Untitled' : null,
        restore: () => restorePage(workspace, page.id),
        remove: () => deletePagePermanently(workspace, page.id),
      };
    }),
    ...databases.loaded().flatMap((handle) =>
      handle
        .snapshot()
        .rows.filter((row) => row.trashedAt !== null)
        .map((row) => ({
          id: row.id,
          title: row.title,
          icon: row.icon,
          trashedAt: row.trashedAt!,
          parentTitle: getPage(workspace, handle.id)?.title || 'Untitled',
          restore: () => restoreRow(handle.doc, row.id),
          remove: () => deleteRow(handle.doc, row.id),
        })),
    ),
  ].sort((a, b) => b.trashedAt - a.trashedAt);

  const q = query.trim().toLowerCase();
  const pages = open ? items.filter((p) => (p.title || 'untitled').toLowerCase().includes(q)) : [];
  const confirmPage =
    confirming && confirming !== 'picked' ? items.find((i) => i.id === confirming) : null;
  const pickedItems = items.filter((i) => picked.has(i.id));
  const togglePicked = (id: string) => {
    const next = new Set(picked);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    setPicked(next);
  };
  // A page inside another picked one goes with it (deleting both would delete it twice).
  const each = (act: (item: TrashItem) => void) => {
    const ids = new Set(pickedItems.map((i) => i.id));
    for (const item of pickedItems) {
      const inside = getAncestorIds(workspace, item.id).some((a) => ids.has(a));
      if (!inside) act(item);
    }
    setPicked(new Set());
  };

  return (
    <>
      <Popover
        open={open}
        onOpenChange={(next) => {
          setOpen(next);
          if (!next) {
            setQuery('');
            setPicked(new Set());
          }
        }}
      >
        <PopoverTrigger asChild>{children}</PopoverTrigger>
        <PopoverContent
          aria-label="Trash"
          side="right"
          align="end"
          className="w-[400px]"
          data-testid="trash"
        >
          <div className="border-b border-line p-2">
            <input
              autoFocus
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder="Search pages in Trash"
              aria-label="Search pages in Trash"
              className="h-8 w-full rounded-md border border-line bg-surface px-2 outline-none focus:border-accent"
            />
          </div>
          {pickedItems.length > 0 && (
            <div
              className="flex items-center gap-1 border-b border-line px-2 py-1 text-xs"
              data-testid="trash-bulk"
            >
              <span className="flex-1 font-medium">{pickedItems.length} selected</span>
              <Button className="h-7 px-2 text-xs" onClick={() => each((item) => item.restore())}>
                <Undo2 size={14} /> Restore
              </Button>
              <Button
                className="h-7 px-2 text-xs hover:text-danger"
                onClick={() => setConfirming('picked')}
              >
                <Trash2 size={14} /> Delete forever
              </Button>
            </div>
          )}
          <ul aria-label="Trashed pages" className="max-h-80 overflow-y-auto p-1">
            {pages.length === 0 && (
              <li className="px-3 py-6 text-center text-muted">
                {q ? 'No matches' : 'Trash is empty'}
              </li>
            )}
            {pages.map((page) => {
              const { parentTitle } = page;
              return (
                <li
                  key={page.id}
                  data-testid="trash-item"
                  className="group flex h-9 cursor-pointer items-center gap-2 rounded-md px-2 hover:bg-hover"
                  onClick={() => {
                    onOpen(page.id);
                    setOpen(false);
                  }}
                >
                  <input
                    type="checkbox"
                    aria-label={`Select ${page.title || 'Untitled'}`}
                    checked={picked.has(page.id)}
                    onClick={(event) => event.stopPropagation()}
                    onChange={() => togglePicked(page.id)}
                    className={
                      picked.size > 0 ? 'shrink-0' : 'shrink-0 opacity-0 group-hover:opacity-100'
                    }
                    data-testid="trash-pick"
                  />
                  <span className="flex size-5 items-center justify-center text-muted">
                    <PageIcon icon={page.icon} size={16} fileUrl={fileUrl} />
                  </span>
                  <span className="flex min-w-0 flex-1 items-baseline gap-1.5">
                    <span className="truncate">{page.title || 'Untitled'}</span>
                    {parentTitle && (
                      <span className="truncate text-xs text-faint">in {parentTitle}</span>
                    )}
                  </span>
                  <IconButton
                    label="Restore"
                    size="sm"
                    onClick={(event) => {
                      event.stopPropagation();
                      page.restore();
                    }}
                  >
                    <Undo2 size={14} />
                  </IconButton>
                  <IconButton
                    label="Delete from Trash"
                    size="sm"
                    onClick={(event) => {
                      event.stopPropagation();
                      setConfirming(page.id);
                    }}
                  >
                    <Trash2 size={14} />
                  </IconButton>
                </li>
              );
            })}
          </ul>
          <p className="border-t border-line px-3 py-2 text-xs text-faint">
            Pages in Trash for over 30 days are deleted automatically.
          </p>
        </PopoverContent>
      </Popover>

      {confirming === 'picked' && pickedItems.length > 0 && (
        <Dialog open onOpenChange={(next) => !next && setConfirming(null)}>
          <DialogContent
            title={`Delete ${pickedItems.length} pages permanently?`}
            className="w-[min(360px,calc(100vw-32px))] text-center"
            data-testid="confirm-delete"
          >
            <p className="px-4 pt-2 text-muted">
              They and their sub-pages will be deleted. This can’t be undone.
            </p>
            <div className="flex flex-col gap-2 p-4">
              <Button
                className="justify-center bg-danger text-danger-fg hover:bg-danger/90 hover:text-danger-fg"
                onClick={() => {
                  each((item) => item.remove());
                  setConfirming(null);
                }}
              >
                Delete permanently
              </Button>
              <Button className="justify-center" onClick={() => setConfirming(null)}>
                Cancel
              </Button>
            </div>
          </DialogContent>
        </Dialog>
      )}
      {confirmPage && (
        <Dialog open onOpenChange={(next) => !next && setConfirming(null)}>
          <DialogContent
            title="Delete page permanently?"
            className="w-[min(360px,calc(100vw-32px))] text-center"
            data-testid="confirm-delete"
          >
            <p className="px-4 pt-2 text-muted">
              “{confirmPage.title || 'Untitled'}” and its sub-pages will be deleted. This can’t be
              undone.
            </p>
            <div className="flex flex-col gap-2 p-4">
              <Button
                className="justify-center bg-danger text-danger-fg hover:bg-danger/90 hover:text-danger-fg"
                onClick={() => {
                  confirmPage.remove();
                  setConfirming(null);
                }}
              >
                Delete permanently
              </Button>
              <Button className="justify-center" onClick={() => setConfirming(null)}>
                Cancel
              </Button>
            </div>
          </DialogContent>
        </Dialog>
      )}
    </>
  );
}
