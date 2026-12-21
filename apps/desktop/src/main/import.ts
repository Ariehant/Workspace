import { basename, extname } from 'node:path';
import type { Worker } from 'node:worker_threads';
import { WORKSPACE_DOC_ID, isTreeDocId } from '@workspace/core';
import { NotionClient, previewNotion } from '@workspace/importers/notion-api';
import { importFilters } from '@workspace/importers/sources';
import { IMPORT_LIMITS, IMPORT_TOO_LONG } from '@workspace/importers/zip';
import type { DocManager } from '@workspace/storage-local';
import { BrowserWindow, dialog, type WebContents } from 'electron';
import { ipcHandle, ipcOn } from './ipc-guard';
import { IPC, type ImportStatus, type NotionCheck } from '../shared/ipc';
import type { ImportJob, ImportWorkerMessage } from './import-worker';
import createImportWorker from './import-worker?nodeWorker';

/** Origin of the updates an import applies (not a window's edit). */
export const IMPORT_ORIGIN = 'import';

/**
 * Imports: pick files (a Notion or Confluence export zip, Evernote .enex, Trello board JSON,
 * Asana or Jira CSV, a monday.com board's .xlsx, Markdown, HTML, CSV or text), build the pages
 * in a worker, then apply them here; or move a Notion workspace across through Notion's API,
 * with an integration's token (used for that import only, never stored). One at a time,
 * cancellable until it's applied, and stopped if it runs too long (the worker checks the other
 * limits).
 */
/** A Notion workspace can be big, and Notion's API is slow (about 3 requests a second). */
const NOTION_TIME_MS = 4 * 60 * 60_000;
const BAD_TOKEN = "That doesn't look like a Notion token: copy it from the integration's page.";

/** An integration's token (`ntn_…`, or an older `secret_…`). */
const validToken = (token: unknown): token is string =>
  typeof token === 'string' && token.length >= 20 && token.length < 300 && /^[\w-]+$/.test(token);

/** A fake Notion for the E2E tests (only there). */
const notionBase = () =>
  process.env.WORKSPACE_E2E ? process.env.WORKSPACE_NOTION_API_BASE || undefined : undefined;
const notionClient = (token: string) => new NotionClient({ token, base: notionBase() });

/** A page tree of this workspace (the renderer's section), else the workspace doc. */
const treeOf = (tree: unknown) =>
  typeof tree === 'string' && isTreeDocId(tree) && tree.length < 64 ? tree : WORKSPACE_DOC_ID;

export function registerImport(deps: {
  manager: DocManager;
  dbPath: string;
  dataDir: string;
  /** Attachments were added (the worker stores them directly). */
  onFiles: () => void;
  /** Who's importing: their own Notion user becomes them (what's assigned to them stays so). */
  self?: () => string;
  /**
   * How long an import may run (`IMPORT_LIMITS.timeMs`, four hours from Notion's API; shorter
   * in the E2E tests).
   */
  timeLimitMs?: number;
}): void {
  let running: Worker | null = null;
  /** Ends the running import quietly (no status of its own): Cancel says what happened. */
  let stopRunning: (() => void) | null = null;

  /** Runs a job in the worker, telling `sender` how it goes; applies the pages at the end. */
  const run = (sender: WebContents, job: ImportJob, timeLimitMs: number) => {
    const send = (status: ImportStatus) => {
      if (!sender.isDestroyed()) sender.send(IPC.importStatus, status);
    };
    const worker = createImportWorker({ workerData: job });
    running = worker;
    let settled = false;
    const settle = (status: ImportStatus) => {
      if (settled) return;
      settled = true;
      clearTimeout(deadline);
      if (running === worker) running = null;
      void worker.terminate();
      send(status);
    };
    // Stopped, not waited for: the worker is terminated wherever it is.
    const deadline = setTimeout(
      () => settle({ state: 'failed', error: IMPORT_TOO_LONG }),
      timeLimitMs,
    );
    stopRunning = () => {
      settled = true;
      clearTimeout(deadline);
      void worker.terminate();
    };
    send({ state: 'running', done: 0, total: 0 });
    worker.on('message', (message: ImportWorkerMessage) => {
      if (settled) return;
      if (message.type === 'progress') send({ state: 'running', ...message });
      else if (message.type === 'error') settle({ state: 'failed', error: message.error });
      else if (message.type === 'docs') {
        try {
          for (const { id, update } of message.docs) {
            deps.manager.applyUpdate(id, update, IMPORT_ORIGIN);
          }
          settle({ state: 'done', report: message.report });
          if (message.report.files > 0) deps.onFiles();
        } catch (error) {
          settle({
            state: 'failed',
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }
    });
    worker.on('error', (error) => settle({ state: 'failed', error: error.message }));
    worker.on('exit', (code) => {
      if (code !== 0) settle({ state: 'failed', error: `Import stopped (exit code ${code})` });
    });
  };

  // `source`: the app the files come from (the picker's filter; any file it reads is fine).
  ipcHandle(IPC.importStart, async (event, tree: unknown, source: unknown) => {
    if (running) throw new Error('An import is already running');
    const window = BrowserWindow.fromWebContents(event.sender);
    const options = {
      title: 'Import',
      properties: ['openFile' as const, 'multiSelections' as const],
      filters: importFilters(source),
    };
    const { canceled, filePaths } = window
      ? await dialog.showOpenDialog(window, options)
      : await dialog.showOpenDialog(options);
    if (canceled || filePaths.length === 0) return false;
    if (running) throw new Error('An import is already running');
    const first = filePaths[0]!;
    const title = filePaths.length === 1 ? basename(first, extname(first)) || 'Import' : 'Import';
    run(
      event.sender,
      { dbPath: deps.dbPath, dataDir: deps.dataDir, paths: filePaths, title, tree: treeOf(tree) },
      deps.timeLimitMs ?? IMPORT_LIMITS.timeMs,
    );
    return true;
  });

  // Notion, connected: what the token can see, then the import. The token stays in memory.
  ipcHandle(IPC.importNotionCheck, async (_event, token: unknown): Promise<NotionCheck> => {
    if (!validToken(token)) return { ok: false, error: BAD_TOKEN };
    try {
      return { ok: true, ...(await previewNotion(notionClient(token))) };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  });
  ipcHandle(IPC.importNotionStart, (event, token: unknown, tree: unknown) => {
    if (running) throw new Error('An import is already running');
    if (!validToken(token)) throw new Error(BAD_TOKEN);
    run(
      event.sender,
      {
        dbPath: deps.dbPath,
        dataDir: deps.dataDir,
        paths: [],
        title: 'Notion',
        tree: treeOf(tree),
        notion: {
          token,
          ...(notionBase() ? { base: notionBase() } : {}),
          ...(deps.self ? { self: deps.self() } : {}),
        },
      },
      deps.timeLimitMs ?? NOTION_TIME_MS,
    );
    return true;
  });

  ipcOn(IPC.importCancel, () => {
    if (!running) return;
    running = null;
    stopRunning?.();
    for (const window of BrowserWindow.getAllWindows()) {
      if (!window.isDestroyed()) window.webContents.send(IPC.importStatus, { state: 'cancelled' });
    }
  });
}
