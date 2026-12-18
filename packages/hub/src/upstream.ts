/**
 * The external server a workspace syncs with, through the hub, only when the person asks
 * ("Sync now"): the hub connects as a replica, sends what was made on this computer since the
 * last sync, takes what the server has that it doesn't (which reaches the apps here live,
 * through `SyncHub`), sends and fetches attachments, then disconnects.
 *
 * The app gives the server's address and the person's token (`link`); the token stays in
 * memory only, and goes only to an https:// server (or one on this computer: `secure-url.ts`).
 * `WORKSPACE_SYNC_AUTO=1` keeps the connection open instead, syncing as changes
 * are made (as without the hub; the end-to-end tests of collaboration use it).
 */
import { createReadStream, createWriteStream, mkdirSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import {
  CloseCode,
  SyncClient,
  type AccessScope,
  type ClientStore,
  type SyncHub,
  type SyncStatus,
} from '@workspace/sync';
import WebSocket from 'ws';
import { credentialUrlProblem, fetchWithCredentials } from './secure-url';
import type { HubStore } from './store';

export interface UpstreamLink {
  /** `https://notes.example.com` */
  server: string;
  token: string;
  /** This computer's device id on the server. */
  deviceId: string;
}

export interface SyncSummary {
  /** Changes sent, and received. */
  pushed: number;
  pulled: number;
  /** Attachments uploaded. */
  files: number;
  at: number;
}

export interface UpstreamStatus {
  linked: boolean;
  /** Syncing with the server now (Sync now, or a live link still catching up). */
  syncing: boolean;
  /** Changes made on this computer that the server doesn't have yet. */
  pending: number;
  /** The newest seq of the hub's log: an app that has applied less is still catching up. */
  latest: number;
  lastSyncedAt: number | null;
  error: string | null;
}

/** Changes of the server's access to pass on to the apps here. */
export interface AccessNews {
  scopes?: AccessScope[];
  lost?: string[];
  lostScopes?: string[];
  /** Docs replaced by the server's copy (it refused changes to them): the apps start over. */
  reset?: string[];
}

export class UpstreamError extends Error {
  constructor(
    readonly code: 'not_linked' | 'unreachable' | 'unauthorized' | 'failed',
    message: string,
  ) {
    super(message);
  }
}

const SYNC_TIMEOUT_MS = 10 * 60_000;
const TIMEOUT_MS = 15_000;

export class Upstream {
  private readonly links = new Map<string, UpstreamLink>();
  private readonly running = new Map<string, Promise<SyncSummary>>();
  private readonly errors = new Map<string, string>();
  /** Auto mode: an open connection per workspace. */
  private readonly live = new Map<string, SyncClient>();

  constructor(
    private readonly store: HubStore,
    private readonly sync: SyncHub,
    private readonly filesDir: string,
    private readonly onAccess: (workspaceId: string, news: AccessNews) => void,
    private readonly log: (line: string) => void = () => {},
    private readonly auto = process.env.WORKSPACE_SYNC_AUTO === '1',
  ) {}

  /** The server for a workspace, and the token to use (from the app). */
  link(workspaceId: string, link: UpstreamLink): void {
    const before = this.links.get(workspaceId);
    this.store.ensureWorkspace(workspaceId);
    this.store.setUpstream(workspaceId, link.server);
    this.links.set(workspaceId, link);
    if (this.auto && (!before || before.token !== link.token || before.server !== link.server)) {
      this.live.get(workspaceId)?.stop();
      this.live.delete(workspaceId);
      this.openLive(workspaceId, link);
    }
  }

  /** Forget the server for now (the app paused syncing): nothing is sent or fetched until it links again. */
  unlink(workspaceId: string): void {
    this.links.delete(workspaceId);
    this.live.get(workspaceId)?.stop();
    this.live.delete(workspaceId);
  }

  linked(workspaceId: string): boolean {
    return this.links.has(workspaceId);
  }

  status(workspaceId: string): UpstreamStatus {
    const state = this.store.upstream(workspaceId);
    return {
      linked: this.links.has(workspaceId),
      syncing: this.running.has(workspaceId) || this.catchingUp(workspaceId),
      pending: this.store.unsentCount(workspaceId),
      latest: this.store.latestSync(workspaceId),
      lastSyncedAt: state.lastSyncedAt,
      error: this.errors.get(workspaceId) ?? null,
    };
  }

  /** A live link (auto mode) connected and still taking the server's changes. */
  private catchingUp(workspaceId: string): boolean {
    const state = this.live.get(workspaceId)?.state.state;
    return state === 'connecting' || state === 'catching-up';
  }

  /** An app added an attachment: in auto mode, send it now. */
  fileAdded(workspaceId: string): void {
    const link = this.links.get(workspaceId);
    if (!link || this.live.get(workspaceId)?.state.state !== 'live') return;
    void this.uploadFiles(workspaceId, link).catch((error: unknown) =>
      this.log(`upload ${workspaceId}: ${String(error)}`),
    );
  }

  /** Something was appended locally: in auto mode, send it. */
  appended(workspaceId: string): void {
    this.live.get(workspaceId)?.flush();
  }

  /** Sync now (one at a time per workspace: a second call joins the first). */
  syncNow(workspaceId: string): Promise<SyncSummary> {
    let run = this.running.get(workspaceId);
    if (!run) {
      run = this.run(workspaceId)
        .then(
          (summary) => {
            this.errors.delete(workspaceId);
            return summary;
          },
          (error: unknown) => {
            this.errors.set(workspaceId, error instanceof Error ? error.message : String(error));
            throw error;
          },
        )
        .finally(() => this.running.delete(workspaceId));
      this.running.set(workspaceId, run);
    }
    return run;
  }

  close(): void {
    for (const client of this.live.values()) client.stop();
    this.live.clear();
  }

  // --- A sync -----------------------------------------------------------------------------

  private async run(workspaceId: string): Promise<SyncSummary> {
    const link = this.links.get(workspaceId);
    if (!link) throw new UpstreamError('not_linked', 'Sign in to the server first.');
    const insecure = credentialUrlProblem(link.server);
    if (insecure) throw new UpstreamError('failed', insecure);
    const counts = { pushed: 0, pulled: 0 };
    let oversized = 0;
    const client = this.client(workspaceId, link, counts, () => oversized++);
    try {
      await new Promise<void>((resolve, reject) => {
        const started = Date.now();
        const settle = (status: SyncStatus) => {
          if (status.state === 'unauthorized') {
            reject(new UpstreamError('unauthorized', `${status.reason}: sign in again.`));
          } else if (status.state === 'error') {
            reject(new UpstreamError('failed', status.reason));
          } else if (status.state === 'offline') {
            reject(new UpstreamError('unreachable', `Can’t reach the server (${status.reason}).`));
          }
        };
        client.onStatus(settle);
        const timer = setInterval(() => {
          if (Date.now() - started > SYNC_TIMEOUT_MS) {
            clearInterval(timer);
            reject(new UpstreamError('failed', 'The sync took too long.'));
            return;
          }
          if (client.state.state !== 'live') return;
          // Changes made here meanwhile go too.
          client.flush();
          if (this.store.unsentCount(workspaceId) - oversized <= 0) {
            clearInterval(timer);
            resolve();
          }
        }, 50);
        client.start();
      });
    } finally {
      await client.idle();
      client.stop();
    }
    const files = await this.uploadFiles(workspaceId, link);
    const at = Date.now();
    this.store.setSynced(workspaceId, at);
    this.log(
      `synced ${workspaceId}: ${counts.pushed} sent, ${counts.pulled} received, ${files} files`,
    );
    return { ...counts, files, at };
  }

  private openLive(workspaceId: string, link: UpstreamLink): void {
    const client = this.client(workspaceId, link, { pushed: 0, pulled: 0 }, () => {});
    client.onStatus((status) => {
      if (status.state === 'live') {
        this.store.setSynced(workspaceId, Date.now());
        void this.uploadFiles(workspaceId, link).catch(() => {});
      }
    });
    this.live.set(workspaceId, client);
    client.start();
  }

  /** A replica client over the hub's log of `workspaceId`. */
  private client(
    workspaceId: string,
    link: UpstreamLink,
    counts: { pushed: number; pulled: number },
    onOversized: () => void,
  ): SyncClient {
    const { store, sync } = this;
    const fromServer = (items: { docId: string; update: Uint8Array }[]) =>
      items.length > 0
        ? sync.appendFromServer(
            workspaceId,
            items.map((i) => ({ docId: i.docId, data: i.update })),
          )
        : Promise.resolve([]);
    const scopes = () => (store.upstream(workspaceId).scopes as AccessScope[] | null) ?? [];
    const clientStore: ClientStore = {
      cursor: () => store.upstream(workspaceId).cursor,
      pending: (limit) =>
        store
          .unsent(workspaceId, limit)
          .map((row) => ({ localId: row.seq, docId: row.docId, update: row.data })),
      acknowledge: (ids) => {
        if (ids.length === 0) return;
        store.setPushed(workspaceId, Math.max(...ids));
        counts.pushed += ids.length;
      },
      applyRemote: async (items, cursor) => {
        await fromServer(items);
        counts.pulled += items.length;
        store.setUpstreamCursor(workspaceId, cursor);
      },
      denied: (items) => {
        this.log(`server refused ${items.length} change(s) in ${workspaceId}`);
      },
      // The server's copy of a doc it refused changes to: it replaces this computer's, here
      // and in the apps (which keep the refused changes in the page's history).
      reset: (docId, state) => {
        store.replaceDoc(workspaceId, docId, state);
        sync.notify(workspaceId);
        this.onAccess(workspaceId, { reset: [docId] });
      },
      applyBackfill: async (items) => void (await fromServer(items)),
      revoke: (docIds, lostScopes) => {
        const kept = scopes().filter((s) => !lostScopes.includes(s.id));
        store.setScopes(workspaceId, kept);
        store.dropDocs(workspaceId, docIds);
        this.onAccess(workspaceId, { lost: docIds, lostScopes, scopes: kept });
      },
      setAccess: (next) => {
        store.setScopes(workspaceId, next);
        this.onAccess(workspaceId, { scopes: next });
      },
      knownScopes: () => scopes().map((s) => s.id),
      scopeOf: (docId) => store.docScope(workspaceId, docId),
    };
    const url = `${link.server.replace(/^http/, 'ws')}/api/sync/${workspaceId}`;
    return new SyncClient({
      store: clientStore,
      deviceId: link.deviceId,
      backoff: { minMs: 1_000, maxMs: 30_000 },
      onOversized,
      onServerBehind: () => {
        // The server lost data (restored from a backup): send it everything again.
        store.setPushed(workspaceId, 0);
      },
      onError: (error) => this.log(`upstream ${workspaceId}: ${String(error)}`),
      connect: (handlers) => {
        const insecure = credentialUrlProblem(url);
        if (insecure) {
          // Never sent: stop (no retries), saying why.
          queueMicrotask(() => handlers.onClose(CloseCode.forbidden, insecure));
          return { send: () => {}, close: () => {} };
        }
        const ws = new WebSocket(url, {
          headers: { authorization: `Bearer ${link.token}` },
          maxPayload: 512 * 1024 * 1024,
          handshakeTimeout: TIMEOUT_MS,
        });
        ws.binaryType = 'nodebuffer';
        ws.on('open', () => handlers.onOpen());
        ws.on('message', (data) => handlers.onMessage(data as Buffer));
        ws.on('close', (code, reason) => handlers.onClose(code, reason.toString()));
        ws.on('unexpected-response', (_request, response) => {
          const status = response.statusCode ?? 0;
          ws.terminate();
          handlers.onClose(
            status === 401
              ? CloseCode.unauthenticated
              : status === 403
                ? CloseCode.forbidden
                : 1006,
            `HTTP ${status}`,
          );
        });
        ws.on('error', () => {});
        return { send: (data) => ws.send(data), close: () => ws.close() };
      },
    });
  }

  // --- Attachments --------------------------------------------------------------------------

  private fileUrl(link: UpstreamLink, workspaceId: string, id: string) {
    return `${link.server}/api/workspaces/${workspaceId}/files/${encodeURIComponent(id)}`;
  }

  private readonly uploads = new Map<string, Promise<number>>();

  /** Upload the attachments the server doesn't have; how many went up. One pass at a time. */
  private uploadFiles(workspaceId: string, link: UpstreamLink): Promise<number> {
    const before = this.uploads.get(workspaceId) ?? Promise.resolve(0);
    const next = before
      .catch(() => 0)
      .then(() => this.uploadPass(workspaceId, link))
      .finally(() => {
        if (this.uploads.get(workspaceId) === next) this.uploads.delete(workspaceId);
      });
    this.uploads.set(workspaceId, next);
    return next;
  }

  private async uploadPass(workspaceId: string, link: UpstreamLink): Promise<number> {
    let uploaded = 0;
    for (const file of this.store.filesToUpload(workspaceId)) {
      const url = this.fileUrl(link, workspaceId, file.id);
      const auth = { authorization: `Bearer ${link.token}` };
      const head = await fetchWithCredentials(fetch, url, {
        method: 'HEAD',
        headers: auth,
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      if (head.status === 404) {
        const response = await fetchWithCredentials(fetch, url, {
          method: 'PUT',
          headers: {
            ...auth,
            'content-type': 'application/octet-stream',
            'x-file-name': encodeURIComponent(file.name),
            'x-file-mime': file.mime,
          },
          body: Readable.toWeb(
            createReadStream(join(this.filesDir, workspaceId, file.id)),
          ) as ReadableStream,
          duplex: 'half',
        } as RequestInit & { duplex: 'half' });
        // Too large for that server: it never will be.
        if (!response.ok && response.status !== 413) {
          throw new UpstreamError('failed', `Uploading ${file.name} failed (${response.status}).`);
        }
        if (response.ok) uploaded++;
      } else if (!head.ok) {
        throw new UpstreamError('failed', `Checking ${file.name} failed (${head.status}).`);
      }
      this.store.markUploaded(workspaceId, file.id);
    }
    return uploaded;
  }

  /** Fetch an attachment this hub doesn't have from the server; false if it hasn't either. */
  async fetchFile(workspaceId: string, id: string): Promise<boolean> {
    const link = this.links.get(workspaceId);
    if (!link) return false;
    const response = await fetchWithCredentials(fetch, this.fileUrl(link, workspaceId, id), {
      headers: { authorization: `Bearer ${link.token}` },
      signal: AbortSignal.timeout(5 * 60_000),
    });
    if (!response.ok || !response.body) return false;
    let name = 'Untitled';
    try {
      name = decodeURIComponent(response.headers.get('x-file-name') ?? '') || name;
    } catch {
      // Keep the default.
    }
    const dir = join(this.filesDir, workspaceId);
    mkdirSync(dir, { recursive: true });
    const target = join(dir, id);
    const partial = `${target}.part`;
    let size = 0;
    const body = Readable.fromWeb(response.body as never);
    body.on('data', (chunk: Buffer) => (size += chunk.length));
    await pipeline(body, createWriteStream(partial));
    renameSync(partial, target);
    this.store.addFile(
      workspaceId,
      {
        id,
        name,
        mime: response.headers.get('content-type') ?? 'application/octet-stream',
        size,
      },
      true,
    );
    return true;
  }
}
