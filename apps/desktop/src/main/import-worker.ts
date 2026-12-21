/**
 * Runs an import off the main thread: unpacks the files (or reads a Notion workspace through
 * Notion's API), builds the new pages' docs, then stores the attachments. The main thread applies the resulting updates, so open windows
 * and the search index see them like any other edit.
 *
 * Archives are unpacked within `IMPORT_LIMITS` (total and per-entry size, entry count, zips in
 * zips, compression ratio), checked while unpacking; the main thread stops the worker after
 * `IMPORT_LIMITS.timeMs`. Nothing is kept from an import that fails: attachments are only
 * stored once every page is built, and the docs are applied only when they all arrive.
 */
import { readFileSync, statSync } from 'node:fs';
import { basename } from 'node:path';
import { parentPort, workerData } from 'node:worker_threads';
import { getPagesMap } from '@workspace/core';
import { isDatabaseDoc } from '@workspace/database';
import {
  ArchiveLimitError,
  formatBytes,
  IMPORT_LIMITS,
  importFiles,
  newBudget,
  unpackArchive,
  type ArchiveFile,
  type ImportReport,
  type ImportTarget,
} from '@workspace/importers';
import { NotionClient, importNotionApi } from '@workspace/importers/notion-api';
import { FileStore, SqliteStore, fileIdFor } from '@workspace/storage-local';
import * as Y from 'yjs';

export interface ImportJob {
  dbPath: string;
  dataDir: string;
  paths: string[];
  title: string;
  /** The page tree the import goes into (the workspace doc, or a scope's tree). */
  tree: string;
  /**
   * Move a Notion workspace across through Notion's API instead of reading files. The token
   * lives only in this job (memory): it isn't stored anywhere.
   */
  notion?: { token: string; base?: string; self?: string };
}

export type ImportWorkerMessage =
  | { type: 'progress'; done: number; total: number }
  /** In the order to apply them: the workspace first, then databases, rows and pages. */
  | { type: 'docs'; docs: { id: string; update: Uint8Array }[]; report: ImportReport }
  | { type: 'error'; error: string };

const job = workerData as ImportJob;
const post = (message: ImportWorkerMessage) => parentPort!.postMessage(message);

/** The chosen files: archives unpacked, all within one budget. */
function readFiles(paths: string[]): ArchiveFile[] {
  const limits = IMPORT_LIMITS;
  const budget = newBudget();
  return paths.flatMap((path): ArchiveFile[] => {
    // Not even read if it's over the limit as it is.
    if (budget.bytes + statSync(path).size > limits.totalBytes)
      throw new ArchiveLimitError(
        `The files come to more than ${formatBytes(limits.totalBytes)}, more than an import can take.`,
      );
    const data = readFileSync(path);
    if (/\.zip$/i.test(path)) return unpackArchive(data, limits, budget);
    budget.bytes += data.length;
    return [{ path: basename(path), data }];
  });
}

async function run(): Promise<void> {
  const store = new SqliteStore(job.dbPath);
  try {
    const workspace = new Y.Doc();
    const updates = store.getUpdates(job.tree);
    if (updates.length) Y.applyUpdate(workspace, Y.mergeUpdates(updates));
    const before = Y.encodeStateVector(workspace);
    const docs = new Map<string, Y.Doc>();
    // Attachments wait until the pages are built: an import that fails leaves none behind.
    const attachments: { bytes: Uint8Array; name: string; mime: string }[] = [];
    let attachmentBytes = 0;
    const target: ImportTarget = {
      workspace,
      doc: (id) => {
        let doc = docs.get(id);
        if (!doc) docs.set(id, (doc = new Y.Doc()));
        return doc;
      },
      storeFile: (bytes, name, mime) => {
        // Held until the end: within what an import may bring in.
        if (attachmentBytes + bytes.length > IMPORT_LIMITS.totalBytes) return null;
        attachmentBytes += bytes.length;
        attachments.push({ bytes, name, mime });
        return fileIdFor(bytes, name);
      },
    };
    const options = {
      title: job.title,
      onProgress: (done: number, total: number) => post({ type: 'progress', done, total }),
    };
    const report = job.notion
      ? await importNotionApi(
          new NotionClient({ token: job.notion.token, base: job.notion.base }),
          target,
          {
            ...options,
            maxFileBytes: IMPORT_LIMITS.entryBytes,
            ...(job.notion.self ? { self: { id: job.notion.self } } : {}),
          },
        )
      : importFiles(readFiles(job.paths), target, options);
    const fileStore = new FileStore(job.dataDir, store);
    for (const { bytes, name, mime } of attachments) fileStore.import(bytes, name, mime);
    const pages = getPagesMap(workspace);
    const rank = (id: string, doc: Y.Doc) => (isDatabaseDoc(doc) ? 0 : pages.has(id) ? 2 : 1);
    const ordered = [...docs].sort(([a, x], [b, y]) => rank(a, x) - rank(b, y));
    post({
      type: 'docs',
      docs: [
        { id: job.tree, update: Y.encodeStateAsUpdate(workspace, before) },
        ...ordered.map(([id, doc]) => ({ id, update: Y.encodeStateAsUpdate(doc) })),
      ],
      report,
    });
  } catch (error) {
    post({ type: 'error', error: error instanceof Error ? error.message : String(error) });
  } finally {
    store.close();
  }
}

void run();
