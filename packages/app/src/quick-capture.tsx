/**
 * Quick capture (the desktop's `#capture` window): a title, an optional note, and where it goes,
 * a new page or a row of a database. Enter adds it and closes the window; Esc closes it.
 * Rows open with the title only: a database's other properties are filled in later.
 */
import {
  FILE_ICON_PREFIX,
  createPage,
  isInTrash,
  listPages,
  roleAllows,
  type DocClient,
  type PageId,
  type PageTree,
} from '@workspace/core';
import { addRow } from '@workspace/database';
import { appendContent } from '@workspace/editor';
import { Button } from '@workspace/ui';
import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import type * as Y from 'yjs';
import { useApp } from './context';
import { keyLabel } from './keys';

/** Where the last capture went (`page`, or a database's id), and the databases used lately. */
export const CAPTURE_SETTING = { target: 'capture.target', recent: 'capture.recent' } as const;
const RECENT = 5;

/** The window's hash: `#capture`. */
export const isCaptureWindow = (hash = window.location.hash) => hash === '#capture';

async function withDoc<T>(client: DocClient, id: string, fn: (doc: Y.Doc) => T): Promise<T> {
  const handle = client.acquire(id);
  try {
    await handle.ready;
    return fn(handle.doc);
  } finally {
    handle.release();
  }
}

/** Add a capture: a new top-level page (the person's private pages when synced) or a row. */
export async function addCapture(options: {
  client: DocClient;
  workspace: PageTree;
  userId: string | null;
  target: 'page' | PageId;
  title: string;
  note: string;
}): Promise<PageId> {
  const { client, workspace, userId, target, title, note } = options;
  const id =
    target === 'page'
      ? createPage(workspace, { parentId: null, title, createdBy: userId })
      : await withDoc(client, target, (doc) => addRow(doc, { actor: userId, title }));
  if (note.trim()) await withDoc(client, id, (doc) => appendContent(doc, [note.trim()]));
  return id;
}

/** Databases a capture can go to, the ones used lately first. */
export function captureTargets(
  workspace: PageTree,
  canEdit: (id: PageId) => boolean,
  recent: readonly string[],
): { id: PageId; title: string; icon: string | null }[] {
  const databases = listPages(workspace)
    .filter((p) => p.kind === 'database' && !isInTrash(workspace, p.id) && canEdit(p.id))
    .map((p) => ({ id: p.id, title: p.title || 'Untitled', icon: p.icon }));
  const rank = (id: string) => {
    const at = recent.indexOf(id);
    return at < 0 ? recent.length : at;
  };
  return databases.sort((a, b) => rank(a.id) - rank(b.id) || a.title.localeCompare(b.title));
}

export function QuickCapture({
  initial,
  onClose,
}: {
  /** Filled in already (something shared from another app). */
  initial?: { title: string; note: string };
  /** Shown inside the app (a sheet) rather than as its own window, which closes itself. */
  onClose?: () => void;
} = {}) {
  const { client, workspace, user, pages, platform } = useApp();
  const [title, setTitle] = useState(initial?.title ?? '');
  const [note, setNote] = useState(initial?.note ?? '');
  const [target, setTarget] = useState<'page' | PageId>('page');
  const [recent, setRecent] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const titleRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!onClose) document.title = 'Quick capture';
    void Promise.all([
      platform.getSetting<string>(CAPTURE_SETTING.target),
      platform.getSetting<string[]>(CAPTURE_SETTING.recent),
    ]).then(([last, used]) => {
      if (last) setTarget(last);
      setRecent(Array.isArray(used) ? used : []);
    });
    titleRef.current?.focus();
  }, [platform, onClose]);

  const targets = useMemo(
    () => captureTargets(workspace, (id) => roleAllows(pages.role(id), 'edit'), recent),
    [workspace, pages, recent],
  );
  // A database that's gone (or can't be edited now): back to a new page.
  const chosen = target === 'page' || targets.some((t) => t.id === target) ? target : 'page';

  const close = onClose ?? (() => window.close());

  const add = async () => {
    if (!title.trim() || busy) return;
    setBusy(true);
    setError(null);
    try {
      await addCapture({
        client,
        workspace,
        userId: user.id,
        target: chosen,
        title: title.trim(),
        note,
      });
      platform.setSetting(CAPTURE_SETTING.target, chosen);
      if (chosen !== 'page') {
        platform.setSetting(
          CAPTURE_SETTING.recent,
          [chosen, ...recent.filter((id) => id !== chosen)].slice(0, RECENT),
        );
      }
      close();
    } catch (cause) {
      console.error('Quick capture failed', cause);
      setError('Couldn’t add it. Try again.');
      setBusy(false);
    }
  };

  const keys = (event: KeyboardEvent) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      close();
    } else if (
      event.key === 'Enter' &&
      (event.target === titleRef.current || event.ctrlKey || event.metaKey)
    ) {
      event.preventDefault();
      void add();
    }
  };

  return (
    <div
      className="flex h-full flex-col gap-3 bg-surface p-4 text-fg"
      onKeyDown={keys}
      data-testid="quick-capture"
    >
      <input
        ref={titleRef}
        className="h-10 rounded-md border border-line bg-surface px-3 text-base outline-none focus:ring-2 focus:ring-accent"
        placeholder="What’s on your mind?"
        aria-label="Title"
        value={title}
        onChange={(e) => setTitle(e.target.value)}
        data-testid="capture-title"
      />
      <textarea
        className="min-h-0 flex-1 resize-none rounded-md border border-line bg-surface px-3 py-2 text-sm outline-none focus:ring-2 focus:ring-accent"
        placeholder="A note (optional)"
        aria-label="Note"
        value={note}
        onChange={(e) => setNote(e.target.value)}
        data-testid="capture-note"
      />
      <div className="flex items-center gap-2 text-sm">
        <label className="flex min-w-0 flex-1 items-center gap-2 text-muted">
          Add to
          <select
            className="h-8 min-w-0 flex-1 rounded-md border border-line bg-surface px-1.5 text-sm text-fg"
            value={chosen}
            onChange={(e) => setTarget(e.target.value)}
            data-testid="capture-target"
          >
            <option value="page">A new page</option>
            {targets.map((t) => (
              <option key={t.id} value={t.id}>
                {t.icon && !t.icon.startsWith(FILE_ICON_PREFIX) ? `${t.icon} ` : ''}
                {t.title}
              </option>
            ))}
          </select>
        </label>
        <Button variant="ghost" onClick={close}>
          Cancel
        </Button>
        <Button
          variant="primary"
          disabled={!title.trim() || busy}
          onClick={() => void add()}
          data-testid="capture-add"
        >
          Add
        </Button>
      </div>
      {error ? (
        <p className="text-xs text-danger">{error}</p>
      ) : (
        <p className="text-xs text-faint">
          {keyLabel('Enter adds it · Ctrl+Enter from the note · Esc closes')}
        </p>
      )}
    </div>
  );
}
