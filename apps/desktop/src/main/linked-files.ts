/**
 * Linked files (Phase 8 N9): pointers to files on this computer, kept in pages instead of
 * copies. The pages hold a linked folder's name and a path inside it (or a full path); where
 * each folder is on this computer is this computer's setting, kept here in the main process
 * (the UI can't change it, so a pointer can't be steered out of its folder).
 *
 * Pointers come from pages other people can edit, so a path in a page is never permission by
 * itself. This computer keeps its own list of grants (`linked-access.ts`): the files picked
 * here and the linked folders chosen here. A pointer is used (looked at, previewed, opened)
 * only where it really is inside one, checked each time. Nothing opens on its own: a file
 * opens when it's clicked, and a program or script never opens from a page.
 */
import { randomBytes } from 'node:crypto';
import { constants, readFileSync, type Stats } from 'node:fs';
import { open, realpath, rename, stat, writeFile } from 'node:fs/promises';
import { basename, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { Readable } from 'node:stream';
import {
  LINKED_FOLDER_NAME,
  linkedFileOf,
  previewKindOf,
  pathInFolder,
  relativeParts,
  type LinkedFileRef,
} from '@workspace/core';
import type { SqliteStore } from '@workspace/storage-local';
import { BrowserWindow, dialog, shell, type OpenDialogOptions } from 'electron';
import { ipcHandle, ipcOn } from './ipc-guard';
import { IPC, type LinkedFileStatus } from '../shared/ipc';
import { access, isWithin, pathStyle, type Access } from './linked-access';

/** This computer's folders, by name. Not readable or writable through the settings IPC. */
export const LINKED_FOLDERS_SETTING = 'linkedFolders';

/**
 * The files picked on this computer (where each really is), in the data folder: not a
 * setting, so not in backups, nor in reach of the settings IPC.
 */
export const LINKED_GRANTS_FILE = 'linked-files.json';
const MAX_GRANTS = 10_000;

/**
 * `ws-file://linked/?ref=…&key=…` serves a linked file the page can preview (images, PDFs,
 * Word documents and Excel workbooks); nothing else. `key` is this run's, known to the app's
 * own pages (the preload asks for it) and not to a website embedded in one.
 */
export const LINKED_PREVIEW_HOST = 'linked';
const PREVIEW_KEY = randomBytes(16).toString('hex');
const PREVIEW_TYPES: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.bmp': 'image/bmp',
  '.pdf': 'application/pdf',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
};
const MAX_PREVIEW_BYTES = 50 * 1024 * 1024;

/** Opening these runs them (or installs, or mounts): never opened from a page. */
const PROGRAMS = new Set([
  '.action',
  '.app',
  '.application',
  '.appimage',
  '.appref-ms',
  '.appx',
  '.bash',
  '.bat',
  '.bin',
  '.cmd',
  '.com',
  '.command',
  '.cpl',
  '.deb',
  '.desktop',
  '.dmg',
  '.exe',
  '.fish',
  '.hta',
  '.inf',
  '.jar',
  '.jnlp',
  '.js',
  '.jse',
  '.ksh',
  '.lnk',
  '.mjs',
  '.msc',
  '.msi',
  '.msix',
  '.msp',
  '.pif',
  '.pkg',
  '.pl',
  '.ps1',
  '.psm1',
  '.py',
  '.rb',
  '.reg',
  '.rpm',
  '.run',
  '.scf',
  '.scpt',
  '.scr',
  '.sh',
  '.terminal',
  '.url',
  '.vb',
  '.vbe',
  '.vbs',
  '.webloc',
  '.workflow',
  '.ws',
  '.wsf',
  '.wsh',
  '.zsh',
]);

type Folders = Record<string, string>;

function readFolders(store: SqliteStore): Folders {
  const raw = store.getSetting<unknown>(LINKED_FOLDERS_SETTING);
  const folders: Folders = {};
  if (!raw || typeof raw !== 'object') return folders;
  for (const [name, path] of Object.entries(raw as Record<string, unknown>)) {
    if (LINKED_FOLDER_NAME.test(name) && typeof path === 'string' && isAbsolute(path)) {
      folders[name] = path;
    }
  }
  return folders;
}

/** The files this computer was given (picked here), kept in the data folder. */
class Grants {
  private files: string[];

  constructor(private readonly path: string) {
    let files: unknown = [];
    try {
      files = (JSON.parse(readFileSync(path, 'utf8')) as { files?: unknown }).files;
    } catch {
      // None yet (or unreadable): nothing is granted.
    }
    this.files = Array.isArray(files)
      ? files.filter((f): f is string => typeof f === 'string' && isAbsolute(f))
      : [];
  }

  list(): string[] {
    return this.files;
  }

  async add(paths: string[]): Promise<void> {
    const style = pathStyle();
    const fresh = paths.filter(
      (path) => !this.files.some((f) => isWithin(f, path, style) && isWithin(path, f, style)),
    );
    if (fresh.length === 0) return;
    this.files = [...this.files, ...fresh].slice(-MAX_GRANTS);
    const temp = `${this.path}.tmp`;
    await writeFile(temp, JSON.stringify({ files: this.files }));
    await rename(temp, this.path);
  }
}

let grants: Grants | null = null;

/** Everything this computer was given: files picked here, and its linked folders. */
const grantsOf = (store: SqliteStore) => [
  ...(grants?.list() ?? []),
  ...Object.values(readFolders(store)),
];

type Located = { path: string } | { problem: 'noFolder' | 'invalid' };

/**
 * Where a pointer says it is on this computer (not yet checked against what's granted here).
 * A full path is given as it is: `access` checks it.
 */
export function locate(ref: LinkedFileRef, folders: Folders): Located {
  if (ref.folder === null) return { path: ref.path };
  const root = folders[ref.folder];
  if (!root) return { problem: 'noFolder' };
  const parts = relativeParts(ref.path);
  if (!parts) return { problem: 'invalid' };
  const full = resolve(root, ...parts);
  const inside = relative(root, full);
  const outside = inside === '..' || inside.startsWith(`..${sep}`) || isAbsolute(inside);
  if (!inside || outside) return { problem: 'invalid' };
  return { path: full };
}

type Where = Access | { problem: 'noFolder' };

/**
 * Where a pointer really is, if this computer may use it. Run right before each use (the file
 * a symlink leads to can change), and use the path it gives, not the pointer's.
 */
async function whereIs(store: SqliteStore, ref: LinkedFileRef | null): Promise<Where> {
  if (!ref) return { problem: 'notGranted' };
  const located = locate(ref, readFolders(store));
  if ('problem' in located) {
    return located.problem === 'noFolder' ? { problem: 'noFolder' } : { problem: 'notGranted' };
  }
  return access(located.path, grantsOf(store), { style: pathStyle() });
}

/** A pointer to `file`: inside the deepest linked folder that holds it, else its full path. */
export function pointerTo(file: string, info: Stats, folders: Folders): LinkedFileRef {
  let best: { folder: string; path: string; depth: number } | null = null;
  for (const [folder, root] of Object.entries(folders)) {
    const path = pathInFolder(root, file, sep as '/' | '\\');
    if (path !== null && (!best || root.length > best.depth)) {
      best = { folder, path, depth: root.length };
    }
  }
  const name = file.split(sep).pop() ?? file;
  return {
    folder: best?.folder ?? null,
    path: best?.path ?? file,
    name,
    size: info.size,
    modifiedAt: Math.round(info.mtimeMs),
  };
}

/** Its name says opening it runs it (a macOS app is a folder named `.app`). */
export const isProgramName = (path: string) => PROGRAMS.has(extname(path).toLowerCase());

function isProgram(path: string, info: Stats): boolean {
  if (isProgramName(path)) return true;
  return process.platform !== 'win32' && info.isFile() && (info.mode & constants.S_IXUSR) !== 0;
}

async function statOf(path: string): Promise<Stats | null> {
  try {
    return await stat(path);
  } catch {
    return null;
  }
}

/** A file name a page gave, safe to suggest in a dialog: no folders, no control characters. */
function suggestedName(name: unknown): string | undefined {
  if (typeof name !== 'string') return undefined;
  const base = (name.split(/[/\\]/).pop() ?? '').replace(/[\p{Cc}:]/gu, '').slice(0, 255);
  return base && base !== '.' && base !== '..' ? base : undefined;
}

const notFound = () => new Response('Not found', { status: 404 });

/** Serve a linked file the page previews (`ws-file://linked/?ref=…`); other files aren't. */
export async function linkedPreview(store: SqliteStore, url: URL): Promise<Response> {
  if (url.searchParams.get('key') !== PREVIEW_KEY) return notFound();
  let ref: LinkedFileRef | null;
  try {
    ref = linkedFileOf(JSON.parse(url.searchParams.get('ref') ?? '') as Record<string, unknown>);
  } catch {
    ref = null;
  }
  const where = await whereIs(store, ref);
  if (!('path' in where)) return notFound();
  const type = PREVIEW_TYPES[extname(where.path).toLowerCase()];
  if (!type) return notFound();
  // Open what was checked, not a symlink put there since, and don't wait on a pipe.
  const flags =
    constants.O_RDONLY |
    (process.platform === 'win32' ? 0 : constants.O_NOFOLLOW | constants.O_NONBLOCK);
  let file;
  try {
    file = await open(where.path, flags);
  } catch {
    return notFound();
  }
  const info = await file.stat().catch(() => null);
  if (!info?.isFile() || info.size > MAX_PREVIEW_BYTES) {
    await file.close();
    return notFound();
  }
  const body = Readable.toWeb(file.createReadStream()) as ReadableStream<Uint8Array>;
  const headers = new Headers({
    'content-type': type,
    'content-length': String(info.size),
    'access-control-allow-origin': '*',
  });
  return new Response(body, { status: 200, headers });
}

/** Handle the linked-file IPC. Call after ready. */
export function registerLinkedFiles(store: SqliteStore, dataDir: string): void {
  grants = new Grants(join(dataDir, LINKED_GRANTS_FILE));
  const windowOf = (sender: Electron.WebContents) => BrowserWindow.fromWebContents(sender);
  const refOf = (value: unknown) =>
    value && typeof value === 'object' ? linkedFileOf(value as Record<string, unknown>) : null;

  // The app's pages ask for this run's preview key once (see LINKED_PREVIEW_HOST).
  ipcOn(
    IPC.linkedPreviewKey,
    (event) => {
      event.returnValue = PREVIEW_KEY;
    },
    { sync: true },
  );

  // Pick files to link (`one`: to locate a moved file, or to choose one this computer
  // wasn't given, suggesting `name`). What's picked is granted here.
  ipcHandle(IPC.linkedPick, async (event, one: unknown, name: unknown) => {
    const defaultPath = one ? suggestedName(name) : undefined;
    const options: OpenDialogOptions = {
      title: !one ? 'Link files' : defaultPath ? 'Choose the file' : 'Locate the file',
      buttonLabel: !one ? 'Link' : defaultPath ? 'Choose' : 'Locate',
      properties: one ? ['openFile'] : ['openFile', 'multiSelections'],
      ...(defaultPath ? { defaultPath } : {}),
    };
    const window = windowOf(event.sender);
    const { canceled, filePaths } = window
      ? await dialog.showOpenDialog(window, options)
      : await dialog.showOpenDialog(options);
    if (canceled) return [];
    const folders = readFolders(store);
    const picked: LinkedFileRef[] = [];
    const real: string[] = [];
    for (const file of filePaths) {
      // Where it really is (symlinks followed): that's what's granted and pointed at.
      const path = await realpath(file).catch(() => null);
      const info = path ? await statOf(path) : null;
      if (!path || !info) continue;
      real.push(path);
      picked.push(pointerTo(path, info, folders));
    }
    await grants?.add(real);
    return picked;
  });

  // What it is here now. Not looked at unless it's granted here.
  ipcHandle(IPC.linkedStatus, async (_event, raw: unknown): Promise<LinkedFileStatus> => {
    const where = await whereIs(store, refOf(raw));
    if ('problem' in where) return { state: where.problem };
    const info = await statOf(where.path);
    if (!info) return { state: 'missing' };
    return {
      state: 'found',
      size: info.isFile() ? info.size : null,
      modifiedAt: Math.round(info.mtimeMs),
      folder: info.isDirectory(),
      preview: info.isFile() && info.size <= MAX_PREVIEW_BYTES ? previewKindOf(where.path) : null,
    };
  });

  // Open with the default app: a file or folder only, and never a program or script (it can
  // be shown in its folder instead, and opened from there).
  ipcHandle(IPC.linkedOpen, async (event, raw: unknown) => {
    const ref = refOf(raw);
    const where = await whereIs(store, ref);
    if (!('path' in where)) return false;
    const info = await statOf(where.path);
    if (!info || !(info.isFile() || info.isDirectory())) return false;
    if (isProgram(where.path, info)) {
      const ask = {
        type: 'warning' as const,
        // The file's own name, not the one the page gives it.
        message: `“${basename(where.path)}” is a program or script`,
        detail: `Programs and scripts don’t open from a page, so a page can’t run anything on this computer:\n${where.path}\n\nTo run it, show it in its folder and open it from there.`,
        buttons: ['Cancel', 'Show in folder'],
        defaultId: 0,
        cancelId: 0,
      };
      const window = windowOf(event.sender);
      const { response } = window
        ? await dialog.showMessageBox(window, ask)
        : await dialog.showMessageBox(ask);
      if (response !== 1) return false;
      const again = await whereIs(store, ref);
      if ('path' in again) shell.showItemInFolder(again.path);
      return false;
    }
    return (await shell.openPath(where.path)) === '';
  });

  ipcHandle(IPC.linkedReveal, async (_event, raw: unknown) => {
    const where = await whereIs(store, refOf(raw));
    if (!('path' in where) || !(await statOf(where.path))) return false;
    shell.showItemInFolder(where.path);
    return true;
  });

  // This computer's folders.
  ipcHandle(IPC.linkedFolders, () => readFolders(store));

  ipcHandle(IPC.linkedFolderChoose, async (event, name: unknown) => {
    if (typeof name !== 'string' || !LINKED_FOLDER_NAME.test(name)) return null;
    const options: OpenDialogOptions = {
      title: `Where is “${name}” on this computer?`,
      buttonLabel: 'Link folder',
      properties: ['openDirectory', 'createDirectory'],
    };
    const window = windowOf(event.sender);
    const { canceled, filePaths } = window
      ? await dialog.showOpenDialog(window, options)
      : await dialog.showOpenDialog(options);
    const picked = filePaths[0];
    if (canceled || !picked) return null;
    // Where it really is: a folder that later turns into a symlink stops counting.
    const path = await realpath(picked).catch(() => null);
    if (!path) return null;
    store.setSetting(LINKED_FOLDERS_SETTING, { ...readFolders(store), [name]: path });
    return path;
  });

  ipcHandle(IPC.linkedFolderForget, (_event, name: unknown) => {
    if (typeof name !== 'string') return;
    const { [name]: _gone, ...rest } = readFolders(store);
    store.setSetting(LINKED_FOLDERS_SETTING, rest);
  });
}
