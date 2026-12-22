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
import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream, mkdirSync, renameSync, rmSync } from 'node:fs';
import { once } from 'node:events';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import {
  CloseCode,
  SyncClient,
  TransferQueue,
  type AccessScope,
  type ClientStore,
  type SyncHub,
  type SyncStatus,
  type TransferContext,
  type TransferRequest,
  type TransferSnapshot,
} from '@workspace/sync';
import WebSocket from 'ws';
import type { E2eApi } from '@workspace/native/e2e-keys';
import {
  secureCoreAvailable,
  UpstreamE2e,
  type E2eStatus,
  type SealedCandidate,
  type SealedUpload,
} from './e2e';
import { credentialUrlProblem, fetchWithCredentials } from './secure-url';
import type { HubFileInfo, HubStore } from './store';

export interface UpstreamLink {
  /** `https://notes.example.com` */
  server: string;
  token: string;
  /** This computer's device id on the server. */
  deviceId: string;
  /**
   * This computer's device secret for encrypted teamspaces (64 bytes; the app keeps it in
   * the OS's secret store, and passes it here, kept in memory only), and its name.
   */
  deviceSecret?: Uint8Array;
  deviceName?: string;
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
  /** Attachments going to and coming from the server, in order (`TransferQueue`). */
  transfers: TransferSnapshot;
  /** Encrypted teamspaces on this computer (null when it can't use them). */
  e2e: E2eStatus | null;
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

/** The device id of changes sent again after the server refused them (`UpstreamE2e.denied`). */
const RESEND_DEVICE = 'hub-resend';

/** A notification that teamspace keys moved (`E2eSignal` in @workspace/core). */
function keysMoved(payload: string): boolean {
  try {
    const signal = JSON.parse(payload) as { e2e?: unknown };
    return signal.e2e === 'keys' || signal.e2e === 'rotate' || signal.e2e === 'epoch';
  } catch {
    return false;
  }
}

const SYNC_TIMEOUT_MS = 10 * 60_000;
const TIMEOUT_MS = 15_000;
/** An upload tries this often before it waits for the next sync (or the next file added). */
const UPLOAD_ATTEMPTS = 3;
const UPLOAD_WAITS = [1_000, 5_000];

export class Upstream {
  private readonly links = new Map<string, UpstreamLink>();
  private readonly running = new Map<string, Promise<SyncSummary>>();
  private readonly errors = new Map<string, string>();
  /** Auto mode: an open connection per workspace. */
  private readonly live = new Map<string, SyncClient>();
  /** Auto mode: changes the server refused as too large (they never go, so files don't wait). */
  private readonly oversized = new Map<string, number>();
  /** Sync now is sending changes: files wait for them. */
  private readonly sending = new Set<string>();
  /**
   * Attachments to and from the server: changes first, a file an app is opening next, then
   * the rest oldest first; one upload and two downloads at a time.
   */
  private readonly transfers = new TransferQueue({
    run: (request, context) => this.transfer(request, context),
    concurrency: { up: 1, down: 2 },
    ready: (request) => request.direction === 'down' || this.filesMayGo(request.group ?? ''),
  });
  private readonly uploadInfo = new Map<string, HubFileInfo>();
  /** Encrypted teamspaces, per workspace (when the app gave a device secret). */
  private readonly e2e = new Map<string, UpstreamE2e>();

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
    const secret = link.deviceSecret;
    const e2e = this.e2e.get(workspaceId);
    if (!secret || secret.byteLength !== 64 || !secureCoreAvailable()) {
      this.e2e.delete(workspaceId);
    } else if (
      !e2e ||
      before?.server !== link.server ||
      !Buffer.from(before.deviceSecret ?? []).equals(Buffer.from(secret))
    ) {
      this.e2e.set(
        workspaceId,
        new UpstreamE2e(
          this.store,
          workspaceId,
          secret,
          link.deviceName ?? 'Desktop',
          this.e2eApi(workspaceId),
          this.log,
        ),
      );
    }
    if (this.auto && (!before || before.token !== link.token || before.server !== link.server)) {
      this.live.get(workspaceId)?.stop();
      this.live.delete(workspaceId);
      this.openLive(workspaceId, link);
    }
  }

  /** Forget the server for now (the app paused syncing): nothing is sent or fetched until it links again. */
  unlink(workspaceId: string): void {
    this.links.delete(workspaceId);
    this.e2e.delete(workspaceId);
    this.live.get(workspaceId)?.stop();
    this.live.delete(workspaceId);
    this.transfers.cancel(workspaceId);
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
      transfers: this.transfers.snapshot(workspaceId),
      e2e: this.e2e.get(workspaceId)?.status(this.scopesOf(workspaceId)) ?? null,
    };
  }

  private scopesOf(workspaceId: string): AccessScope[] {
    return (this.store.upstream(workspaceId).scopes as AccessScope[] | null) ?? [];
  }

  /** Changes made here that can go now (not those waiting for a teamspace key). */
  private sendable(workspaceId: string, oversized: number): number {
    const heldFrom = this.e2e.get(workspaceId)?.heldFrom ?? null;
    const held = heldFrom === null ? 0 : this.store.unsentCount(workspaceId, heldFrom);
    return this.store.unsentCount(workspaceId) - oversized - held;
  }

  /** The server's key routes, with this workspace's link (`E2eKeys`). */
  private e2eApi(workspaceId: string): E2eApi {
    return {
      request: async <T>(method: string, path: string, body?: unknown) => {
        const link = this.links.get(workspaceId);
        if (!link) throw new UpstreamError('not_linked', 'Sign in to the server first.');
        const response = await fetchWithCredentials(fetch, `${link.server}${path}`, {
          method,
          headers: {
            authorization: `Bearer ${link.token}`,
            ...(body === undefined ? {} : { 'content-type': 'application/json' }),
          },
          body: body === undefined ? undefined : JSON.stringify(body),
          signal: AbortSignal.timeout(TIMEOUT_MS),
        });
        const text = await response.text();
        let parsed: unknown = {};
        try {
          parsed = text ? JSON.parse(text) : {};
        } catch {
          // Not JSON: the status says enough.
        }
        return { status: response.status, body: parsed as T };
      },
    };
  }

  /**
   * Bring a workspace's teamspace keys up to date (after access changed, or the server said
   * keys moved), add what that opened to the log, and send what was waiting for a key.
   */
  private refreshKeys(workspaceId: string): Promise<void> {
    const e2e = this.e2e.get(workspaceId);
    if (!e2e) return Promise.resolve();
    return e2e
      .refresh(this.scopesOf(workspaceId))
      .then(async (opened) => {
        await this.fromServer(workspaceId, opened);
        this.live.get(workspaceId)?.flush();
      })
      .catch((error: unknown) => this.log(`e2e ${workspaceId}: ${String(error)}`));
  }

  private fromServer(workspaceId: string, items: { docId: string; update: Uint8Array }[]) {
    return items.length > 0
      ? this.sync.appendFromServer(
          workspaceId,
          items.map((i) => ({ docId: i.docId, data: i.update })),
        )
      : Promise.resolve([]);
  }

  /** A live link (auto mode) connected and still taking the server's changes. */
  private catchingUp(workspaceId: string): boolean {
    const state = this.live.get(workspaceId)?.state.state;
    return state === 'connecting' || state === 'catching-up';
  }

  /**
   * An app added an attachment: in auto mode, queue it (it goes once the server is reachable
   * and the changes before it have gone).
   */
  fileAdded(workspaceId: string): void {
    if (!this.links.has(workspaceId) || !this.live.has(workspaceId)) return;
    void this.uploadFiles(workspaceId).catch((error: unknown) =>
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
    this.transfers.cancel();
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
    this.sending.add(workspaceId);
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
          if (client.state.state !== 'live' || this.e2e.get(workspaceId)?.busy) return;
          // Changes made here meanwhile go too.
          client.flush();
          if (this.sendable(workspaceId, oversized) <= 0) {
            clearInterval(timer);
            resolve();
          }
        }, 50);
        client.start();
      });
    } finally {
      await client.idle();
      client.stop();
      this.sending.delete(workspaceId);
    }
    const files = await this.uploadFiles(workspaceId);
    const at = Date.now();
    this.store.setSynced(workspaceId, at);
    this.log(
      `synced ${workspaceId}: ${counts.pushed} sent, ${counts.pulled} received, ${files} files`,
    );
    return { ...counts, files, at };
  }

  private openLive(workspaceId: string, link: UpstreamLink): void {
    this.oversized.set(workspaceId, 0);
    const client = this.client(workspaceId, link, { pushed: 0, pulled: 0 }, () =>
      this.oversized.set(workspaceId, (this.oversized.get(workspaceId) ?? 0) + 1),
    );
    client.onStatus((status) => {
      if (status.state === 'live') {
        this.store.setSynced(workspaceId, Date.now());
        void this.uploadFiles(workspaceId).catch(() => {});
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
    const e2e = () => this.e2e.get(workspaceId);
    // Sealed docs come in bundles: opened here (`UpstreamE2e`), or never sent at all.
    const fromServer = (items: { docId: string; update: Uint8Array }[]) =>
      this.fromServer(workspaceId, e2e()?.open(items) ?? items);
    const scopes = () => this.scopesOf(workspaceId);
    const clientStore: ClientStore = {
      cursor: () => store.upstream(workspaceId).cursor,
      pending: (limit) => {
        const rows = store.unsent(workspaceId, limit);
        const sealing = e2e();
        return sealing
          ? sealing.seal(rows, scopes())
          : rows.map((row) => ({ localId: row.seq, docId: row.docId, update: row.data }));
      },
      acknowledge: (ids) => {
        if (ids.length === 0) return;
        store.setPushed(workspaceId, Math.max(...ids));
        counts.pushed += ids.length;
        // Files wait for changes: the line may move now.
        this.transfers.kick();
      },
      applyRemote: async (items, cursor) => {
        await fromServer(items);
        counts.pulled += items.length;
        store.setUpstreamCursor(workspaceId, cursor);
      },
      denied: (items) => {
        this.log(`server refused ${items.length} change(s) in ${workspaceId}`);
        if (e2e()?.denied(items, scopes())) void this.refreshKeys(workspaceId);
      },
      // The server's copy of a doc it refused changes to: it replaces this computer's, here
      // and in the apps (which keep the refused changes in the page's history). In an
      // encrypted teamspace, changes refused for an old key go again on top.
      reset: async (docId, state) => {
        const sealing = e2e();
        store.replaceDoc(workspaceId, docId, sealing ? sealing.resetState(docId, state) : state);
        const again = sealing?.takeResend(docId) ?? [];
        if (again.length > 0) {
          await sync.appendAs(
            workspaceId,
            again.map((data) => ({ docId, data })),
            RESEND_DEVICE,
          );
        }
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
        const sealing = e2e();
        if (sealing) sealing.accessSeen = true;
        this.onAccess(workspaceId, { scopes: next });
        void this.refreshKeys(workspaceId);
      },
      knownScopes: () => scopes().map((s) => s.id),
      scopeOf: (docId) => store.docScope(workspaceId, docId),
    };
    const url = `${link.server.replace(/^http/, 'ws')}/api/sync/${workspaceId}`;
    const fresh = e2e();
    if (fresh) fresh.accessSeen = false;
    const client: SyncClient = new SyncClient({
      store: clientStore,
      deviceId: link.deviceId,
      // Encrypted teamspaces only with a device to seal with (else the server hides them).
      sealedDocs: this.e2e.has(workspaceId),
      onNotify: (payload) => {
        if (keysMoved(payload)) void this.refreshKeys(workspaceId);
      },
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
    // Each connection gets the scopes anew (see `UpstreamE2e.accessSeen`).
    client.onStatus((status) => {
      const sealing = e2e();
      if (sealing && status.state !== 'live' && status.state !== 'catching-up') {
        sealing.accessSeen = false;
      }
    });
    return client;
  }

  // --- Attachments --------------------------------------------------------------------------

  private fileUrl(link: UpstreamLink, workspaceId: string, id: string) {
    return `${link.server}/api/workspaces/${workspaceId}/files/${encodeURIComponent(id)}`;
  }

  /** Whether attachments may go now: linked, and no changes waiting to go before them. */
  private filesMayGo(workspaceId: string): boolean {
    if (!this.links.has(workspaceId) || this.sending.has(workspaceId)) return false;
    // Sync now, past its changes; or no live link (files go with Sync now only).
    const live = this.live.get(workspaceId);
    if (!live || this.running.has(workspaceId)) return true;
    return (
      live.state.state === 'live' &&
      this.sendable(workspaceId, this.oversized.get(workspaceId) ?? 0) <= 0
    );
  }

  /**
   * Queue the attachments the server doesn't have (oldest first) and wait for them; how many
   * went. One that fails after a few tries fails the sync, and is tried again next time.
   */
  private async uploadFiles(workspaceId: string): Promise<number> {
    // Which go sealed is worked out afresh (the docs may have changed since).
    this.e2e.get(workspaceId)?.filesChanged();
    const outcomes = this.store.filesToUpload(workspaceId).map((file) => {
      const key = `${workspaceId}:${file.id}`;
      this.uploadInfo.set(key, file);
      return this.transfers
        .add({
          key,
          direction: 'up',
          name: file.name,
          size: file.size,
          maxAttempts: UPLOAD_ATTEMPTS,
          waits: UPLOAD_WAITS,
          group: workspaceId,
        })
        .then((outcome) => ({ file, outcome }));
    });
    this.transfers.kick();
    let uploaded = 0;
    let failed: string | null = null;
    for (const { file, outcome } of await Promise.all(outcomes)) {
      if (outcome.ok) uploaded++;
      else failed ??= `Uploading ${file.name} failed (${outcome.error}).`;
    }
    if (failed) throw new UpstreamError('failed', failed);
    return uploaded;
  }

  /** Send or fetch one attachment (the queue decides when). */
  private async transfer(request: TransferRequest, context: TransferContext): Promise<void> {
    const workspaceId = request.group ?? '';
    const link = this.links.get(workspaceId);
    if (!link) throw new Error('Not signed in to the server.');
    const id = request.key.slice(workspaceId.length + 1);
    const url = this.fileUrl(link, workspaceId, id);
    const auth = { authorization: `Bearer ${link.token}` };
    if (request.direction === 'down') return this.download(workspaceId, id, url, auth, context);
    const file = this.uploadInfo.get(request.key);
    if (!file) throw new Error('Not queued.');
    // Shown by a page of an encrypted teamspace: it goes sealed.
    const sealing = this.e2e.get(workspaceId);
    const scope = sealing?.fileScope(file.id, this.scopesOf(workspaceId));
    if (sealing && scope) {
      const sealed = sealing.sealFile(file.id, scope, { name: file.name, mime: file.mime });
      if (!sealed) throw new Error('it waits for the teamspace’s key');
      await this.uploadSealed(workspaceId, link, file, scope, sealed, auth, context);
      this.store.markUploaded(workspaceId, file.id);
      this.uploadInfo.delete(request.key);
      return;
    }
    const head = await fetchWithCredentials(fetch, url, {
      method: 'HEAD',
      headers: auth,
      signal: AbortSignal.any([context.signal, AbortSignal.timeout(TIMEOUT_MS)]),
    });
    if (head.status === 404) {
      const source = createReadStream(join(this.filesDir, workspaceId, file.id));
      let sent = 0;
      source.on('data', (chunk: Buffer | string) => {
        sent += chunk.length;
        context.progress(sent);
      });
      const response = await fetchWithCredentials(fetch, url, {
        method: 'PUT',
        headers: {
          ...auth,
          'content-type': 'application/octet-stream',
          'x-file-name': encodeURIComponent(file.name),
          'x-file-mime': file.mime,
        },
        body: Readable.toWeb(source) as ReadableStream,
        duplex: 'half',
        signal: context.signal,
      } as RequestInit & { duplex: 'half' }).finally(() => source.destroy());
      // Too large for that server: it never will be.
      if (response.status === 413) this.log(`${file.name} is too large for the server`);
      else if (!response.ok) throw new Error(`the server answered ${response.status}`);
    } else if (!head.ok) {
      throw new Error(`checking it failed: ${head.status}`);
    }
    this.store.markUploaded(workspaceId, file.id);
    this.uploadInfo.delete(request.key);
  }

  /** Send a sealed attachment (`UpstreamE2e.sealFile`), unless the server has it already. */
  private async uploadSealed(
    workspaceId: string,
    link: UpstreamLink,
    file: HubFileInfo,
    scope: string,
    sealed: SealedUpload,
    auth: Record<string, string>,
    context: TransferContext,
  ): Promise<void> {
    const url = this.fileUrl(link, workspaceId, sealed.id);
    const head = await fetchWithCredentials(fetch, url, {
      method: 'HEAD',
      headers: auth,
      signal: AbortSignal.any([context.signal, AbortSignal.timeout(TIMEOUT_MS)]),
    });
    if (head.ok) return;
    if (head.status !== 404) throw new Error(`checking it failed: ${head.status}`);
    const path = join(this.filesDir, workspaceId, file.id);
    async function* body() {
      yield sealed.head;
      let read = 0;
      for await (const chunk of createReadStream(path) as AsyncIterable<Buffer>) {
        read += chunk.length;
        context.progress(read);
        const out = sealed.sealer.push(chunk);
        if (out.length > 0) yield out;
      }
      yield sealed.sealer.finish();
    }
    const response = await fetchWithCredentials(fetch, url, {
      method: 'PUT',
      headers: { ...auth, 'content-type': 'application/octet-stream', 'x-scope-id': scope },
      body: Readable.toWeb(Readable.from(body())) as ReadableStream,
      duplex: 'half',
      signal: context.signal,
    } as RequestInit & { duplex: 'half' });
    if (response.status === 413) this.log(`${file.name} is too large for the server`);
    else if (!response.ok) throw new Error(`the server answered ${response.status}`);
  }

  /**
   * Fetch a sealed attachment: tried under each key this device has for its teamspace
   * (newest first), opened as it streams in, and kept only if it matches its content hash.
   */
  private async downloadSealed(
    workspaceId: string,
    id: string,
    candidates: SealedCandidate[],
    auth: Record<string, string>,
    context: TransferContext,
  ): Promise<void> {
    const link = this.links.get(workspaceId);
    if (!link) throw new Error('Not signed in to the server.');
    for (const candidate of candidates) {
      const response = await fetchWithCredentials(
        fetch,
        this.fileUrl(link, workspaceId, candidate.id),
        {
          headers: auth,
          signal: AbortSignal.any([context.signal, AbortSignal.timeout(60 * 60_000)]),
        },
      );
      if (response.status === 404) {
        await response.body?.cancel().catch(() => {});
        continue;
      }
      if (!response.ok || !response.body) throw new Error(`the server answered ${response.status}`);
      return this.writeSealed(workspaceId, id, candidate, response, context);
    }
    throw new Error('the server hasn’t it');
  }

  private async writeSealed(
    workspaceId: string,
    id: string,
    candidate: SealedCandidate,
    response: Response,
    context: TransferContext,
  ): Promise<void> {
    const length = Number(response.headers.get('content-length'));
    const total = Number.isFinite(length) && length > 0 ? length : undefined;
    const dir = join(this.filesDir, workspaceId);
    mkdirSync(dir, { recursive: true });
    const target = join(dir, id);
    const partial = `${target}.part`;
    const out = createWriteStream(partial);
    const hash = createHash('sha256');
    let size = 0;
    let received = 0;
    let head: Uint8Array = new Uint8Array(0);
    let opener: ReturnType<SealedCandidate['open']> | null = null;
    // The sealed lead: u32 length | {name, mime} JSON (read, then the file's own bytes).
    let lead: Uint8Array | null = new Uint8Array(0);
    let meta: { name?: unknown; mime?: unknown } = {};
    const concat = (a: Uint8Array, b: Uint8Array) => {
      const c = new Uint8Array(a.length + b.length);
      c.set(a);
      c.set(b, a.length);
      return c;
    };
    const write = async (bytes: Uint8Array) => {
      if (bytes.length === 0) return;
      hash.update(bytes);
      size += bytes.length;
      if (!out.write(bytes)) await once(out, 'drain');
    };
    const plain = async (bytes: Uint8Array) => {
      if (lead === null) return write(bytes);
      lead = concat(lead, bytes);
      if (lead.length < 4) return;
      const n = new DataView(lead.buffer, lead.byteOffset).getUint32(0);
      if (n > 64 * 1024) throw new Error('its details are too long');
      if (lead.length < 4 + n) return;
      meta = JSON.parse(new TextDecoder().decode(lead.subarray(4, 4 + n))) as typeof meta;
      const rest = lead.subarray(4 + n);
      lead = null;
      await write(rest);
    };
    try {
      for await (const chunk of Readable.fromWeb(response.body as never) as AsyncIterable<Buffer>) {
        received += chunk.length;
        context.progress(received, total);
        if (opener) {
          await plain(opener.push(chunk));
          continue;
        }
        head = concat(head, chunk);
        if (head.length < 2) continue;
        const n = new DataView(head.buffer, head.byteOffset).getUint16(0);
        if (head.length < 2 + n) continue;
        opener = candidate.open(head.subarray(2, 2 + n));
        await plain(opener.push(head.subarray(2 + n)));
      }
      if (!opener) throw new Error('it was cut short');
      await plain(opener.finish());
      if (lead !== null) throw new Error('it was cut short');
      out.end();
      await once(out, 'finish');
      if (hash.digest('hex') !== id.slice(0, 64)) throw new Error('it doesn’t match its content');
    } catch (error) {
      out.destroy();
      rmSync(partial, { force: true });
      throw error;
    }
    renameSync(partial, target);
    const name = typeof meta.name === 'string' && meta.name ? meta.name.slice(0, 255) : 'Untitled';
    const mime =
      typeof meta.mime === 'string' && /^[\w.+-]+\/[\w.+-]+$/.test(meta.mime)
        ? meta.mime
        : 'application/octet-stream';
    context.describe(name);
    this.store.addFile(workspaceId, { id, name, mime, size }, true);
  }

  /** Fetch an attachment this hub doesn't have from the server; false if it hasn't either. */
  async fetchFile(workspaceId: string, id: string): Promise<boolean> {
    if (!this.links.has(workspaceId)) return false;
    const outcome = await this.transfers.add({
      key: `${workspaceId}:${id}`,
      direction: 'down',
      name: 'Attachment',
      size: null,
      // An app is opening it: ahead of the rest. The app asks again if it isn't there yet.
      priority: 0,
      maxAttempts: 1,
      group: workspaceId,
    });
    return outcome.ok;
  }

  private async download(
    workspaceId: string,
    id: string,
    url: string,
    auth: Record<string, string>,
    context: TransferContext,
  ): Promise<void> {
    // Shown by a page of an encrypted teamspace: it's there sealed.
    const sealing = this.e2e.get(workspaceId);
    const scope = sealing?.fileScope(id, this.scopesOf(workspaceId));
    if (sealing && scope) {
      return this.downloadSealed(workspaceId, id, sealing.fileCandidates(id, scope), auth, context);
    }
    const response = await fetchWithCredentials(fetch, url, {
      headers: auth,
      signal: AbortSignal.any([context.signal, AbortSignal.timeout(60 * 60_000)]),
    });
    if (!response.ok || !response.body) throw new Error(`the server answered ${response.status}`);
    let name = 'Untitled';
    try {
      name = decodeURIComponent(response.headers.get('x-file-name') ?? '') || name;
    } catch {
      // Keep the default.
    }
    context.describe(name);
    const length = Number(response.headers.get('content-length'));
    const total = Number.isFinite(length) && length > 0 ? length : undefined;
    const dir = join(this.filesDir, workspaceId);
    mkdirSync(dir, { recursive: true });
    const target = join(dir, id);
    const partial = `${target}.part`;
    let size = 0;
    const body = Readable.fromWeb(response.body as never);
    body.on('data', (chunk: Buffer) => {
      size += chunk.length;
      context.progress(size, total);
    });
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
  }
}
