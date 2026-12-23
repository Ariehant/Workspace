/**
 * Offline storage for the web app: the docs opened here, the edits the server hasn't
 * acknowledged yet, and what's needed to start (who's signed in, the workspace, its scopes
 * and settings), in this browser's IndexedDB. The app then reopens without the server,
 * shows what was last seen, keeps edits, and sends them when it's back.
 *
 * Each account has a database of its own (`workspace-offline:<user id>`), so someone else
 * signing in on this browser never sees, nor sends, what was kept for another account.
 * Signing out deletes the account's database, in every tab at once (accountChannel).
 */
import type { PushItem } from '@workspace/sync';
import { NoAccessError, type PartialClient } from '@workspace/sync';
import * as Y from 'yjs';

/** Before databases were per account: one for whoever was signed in. */
const LEGACY_DB = 'workspace-offline';
const dbName = (userId: string) => `${LEGACY_DB}:${userId}`;
const DOCS = 'docs';
const KEPT = 'kept';

function request<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error('IndexedDB failed'));
  });
}

/** Open a database, made with its two stores if new. */
async function openDb(name: string): Promise<IDBDatabase> {
  const req = indexedDB.open(name, 1);
  req.onupgradeneeded = () => {
    req.result.createObjectStore(DOCS);
    req.result.createObjectStore(KEPT);
  };
  return request(req);
}

/** An existing database, or null (without making one). */
async function openExisting(name: string): Promise<IDBDatabase | null> {
  const req = indexedDB.open(name, 1);
  let missing = false;
  req.onupgradeneeded = () => {
    missing = true;
    req.transaction?.abort();
  };
  try {
    return await request(req);
  } catch (error) {
    if (missing) return null;
    throw error;
  }
}

function deleteDb(name: string): Promise<void> {
  return new Promise<void>((resolve) => {
    const req = indexedDB.deleteDatabase(name);
    // Blocked: another tab still has it open; it's deleted once that one lets go.
    req.onsuccess = req.onerror = req.onblocked = () => resolve();
  });
}

/**
 * The database from before accounts had their own: moved into the account it belonged to
 * (`owner`, who was signed in when it was written), or deleted if that's someone else.
 */
async function adoptLegacy(db: IDBDatabase, userId: string, owner: string | null) {
  const legacy = await openExisting(LEGACY_DB);
  if (!legacy) return;
  try {
    if (owner === userId) {
      for (const name of [DOCS, KEPT]) {
        const from = legacy.transaction(name, 'readonly').objectStore(name);
        const [keys, values] = await Promise.all([
          request(from.getAllKeys()),
          request(from.getAll()),
        ]);
        const to = db.transaction(name, 'readwrite').objectStore(name);
        keys.forEach((key, i) => to.put(values[i], key));
        await new Promise<void>((resolve, reject) => {
          to.transaction.oncomplete = () => resolve();
          to.transaction.onerror = () =>
            reject(to.transaction.error ?? new Error('IndexedDB failed'));
        });
      }
    }
  } finally {
    legacy.close();
    await deleteDb(LEGACY_DB);
  }
}

/** One workspace's offline copy (null where IndexedDB isn't there, e.g. private windows). */
export class OfflineStore {
  private closed = false;

  private constructor(
    private readonly db: IDBDatabase,
    private readonly workspaceId: string,
  ) {
    // Another tab is deleting it (signing out): let go at once, and keep nothing more.
    db.onversionchange = () => this.close();
  }

  /**
   * `userId`'s copy of the workspace. `legacyOwner`: who was signed in when this browser last
   * kept things in the shared database of earlier versions (their copy moves over).
   */
  static async open(
    userId: string,
    workspaceId: string,
    legacyOwner: string | null = null,
  ): Promise<OfflineStore | null> {
    try {
      const db = await openDb(dbName(userId));
      await adoptLegacy(db, userId, legacyOwner).catch(() => {});
      return new OfflineStore(db, workspaceId);
    } catch {
      return null;
    }
  }

  /** Delete what's kept here for `userId` (signing out), and anything from before. */
  static async clear(userId: string | null): Promise<void> {
    await Promise.all([...(userId ? [deleteDb(dbName(userId))] : []), deleteDb(LEGACY_DB)]);
  }

  /** Stop using the database (signed out here or in another tab): reads find nothing, writes keep nothing. */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.db.close();
  }

  private key = (id: string) => `${this.workspaceId}/${id}`;

  private store(name: string, mode: IDBTransactionMode) {
    if (this.closed) throw new Error('The offline copy is closed');
    return this.db.transaction(name, mode).objectStore(name);
  }

  async getDoc(docId: string): Promise<Uint8Array | null> {
    const value = (await request(this.store(DOCS, 'readonly').get(this.key(docId)))) as
      Uint8Array | undefined;
    return value ?? null;
  }

  async putDoc(docId: string, state: Uint8Array): Promise<unknown> {
    return request(this.store(DOCS, 'readwrite').put(state, this.key(docId)));
  }

  async deleteDoc(docId: string): Promise<unknown> {
    return request(this.store(DOCS, 'readwrite').delete(this.key(docId)));
  }

  async get<T>(name: string): Promise<T | null> {
    return ((await request(this.store(KEPT, 'readonly').get(this.key(name)))) as T) ?? null;
  }

  async put(name: string, value: unknown): Promise<unknown> {
    return request(this.store(KEPT, 'readwrite').put(value, this.key(name)));
  }
}

/**
 * Tabs of this browser tell each other about signing out: each lets go of its offline copy and
 * goes back to the start, so none keeps showing (or saving) the account's pages.
 */
export const ACCOUNT_CHANNEL = 'workspace-account';
export type AccountMessage = { type: 'signed-out'; userId: string | null };

export function accountChannel(): BroadcastChannel | null {
  try {
    return new BroadcastChannel(ACCOUNT_CHANNEL);
  } catch {
    return null;
  }
}

const SAVE_MS = 400;

/**
 * The app's docs through the sync client, kept offline: a doc opens from its copy here when
 * there is one (the server's state merges in when it comes), and every change (here or from
 * the server) is saved. Unacknowledged pushes are saved too, and sent again on the next start.
 * A doc never opened here still waits for the server (an empty stand-in could clash with the
 * server's copy when they merge, e.g. a database's schema made twice).
 */
export class OfflineDocs {
  /** Saved state and the changes since, per doc this tab has open (and how many times). */
  private readonly states = new Map<
    string,
    { saved: Uint8Array | null; since: Uint8Array[]; refs: number }
  >();
  private timer: ReturnType<typeof setTimeout> | null = null;
  private outboxTimer: ReturnType<typeof setTimeout> | null = null;
  private outbox: PushItem[] = [];

  constructor(
    private readonly store: OfflineStore | null,
    private readonly client: () => PartialClient,
    /** A change to show (the server's, or a merged state). */
    private readonly emit: (docId: string, update: Uint8Array) => void,
    /**
     * Docs kept in memory only, never in this browser's storage, nor their unsent changes
     * (an end-to-end encrypted teamspace's: the browser would hold them readable).
     */
    private readonly memoryOnly: (docId: string) => boolean = () => false,
  ) {
    // Saved before the tab goes away, as far as the browser allows.
    globalThis.addEventListener?.('pagehide', () => {
      void this.save();
      void this.saveOutbox();
    });
  }

  /** Pushes kept from before (a reload or crash while offline): sent again. */
  async restore(): Promise<void> {
    const kept = (await this.store?.get<PushItem[]>('outbox').catch(() => null)) ?? [];
    for (const item of kept) this.client().push(item.docId, item.update, item.scope);
  }

  async open(docId: string): Promise<Uint8Array> {
    const open = this.states.get(docId);
    if (open) {
      // Open already (another view of it): what's kept here, with the changes since.
      open.refs++;
      const remote = this.client().open(docId);
      const parts = [open.saved, ...open.since].filter((p): p is Uint8Array => !!p);
      if (parts.length) {
        remote.catch(() => {});
        return parts.length === 1 ? parts[0]! : Y.mergeUpdates(parts);
      }
      return remote;
    }
    const entry = { saved: null as Uint8Array | null, since: [] as Uint8Array[], refs: 1 };
    this.states.set(docId, entry);
    const cached = (await this.store?.getDoc(docId).catch(() => null)) ?? null;
    entry.saved = cached;
    const remote = this.client().open(docId);
    if (!cached) {
      const state = await remote;
      this.record(docId, state);
      return state;
    }
    // Shown from here at once; the server's state (or a refusal) follows.
    remote.then(
      (state) => {
        this.record(docId, state);
        this.emit(docId, state);
      },
      (error: unknown) => {
        if (error instanceof NoAccessError) void this.store?.deleteDoc(docId);
      },
    );
    return cached;
  }

  /** A change from the server (or kept here): saved, then shown. */
  received(docId: string, update: Uint8Array): void {
    this.record(docId, update);
    this.emit(docId, update);
  }

  /**
   * Docs taken away by the server (no longer readable, or now readable only in another
   * form, e.g. a database whose rules restrict this person): their copies here go.
   */
  async forget(docIds: readonly string[]): Promise<void> {
    for (const docId of docIds) {
      this.states.delete(docId);
      await this.store?.deleteDoc(docId).catch(() => {});
    }
  }

  push(docId: string, update: Uint8Array): void {
    this.record(docId, update);
    this.client().push(docId, update);
  }

  close(docId: string): void {
    this.client().close(docId);
    const entry = this.states.get(docId);
    if (!entry || --entry.refs > 0) return;
    void this.save(docId).then(() => {
      if (entry.refs <= 0 && this.states.get(docId) === entry) this.states.delete(docId);
    });
  }

  /** The client's unacknowledged pushes changed. */
  pending(items: PushItem[]): void {
    this.outbox = items;
    if (this.outboxTimer) clearTimeout(this.outboxTimer);
    this.outboxTimer = setTimeout(() => void this.saveOutbox(), 100);
  }

  private async saveOutbox(): Promise<void> {
    if (this.outboxTimer) clearTimeout(this.outboxTimer);
    this.outboxTimer = null;
    await this.store
      ?.put(
        'outbox',
        this.outbox.filter((item) => !this.memoryOnly(item.docId)),
      )
      .catch(() => {});
  }

  private record(docId: string, update: Uint8Array): void {
    const entry = this.states.get(docId);
    if (!entry || !this.store) return;
    entry.since.push(update);
    this.timer ??= setTimeout(() => {
      this.timer = null;
      void this.save();
    }, SAVE_MS);
  }

  /** Write the changed docs (or one), each merged into a single state. */
  private async save(only?: string): Promise<void> {
    if (!this.store) return;
    for (const [docId, entry] of this.states) {
      if ((only && docId !== only) || entry.since.length === 0) continue;
      const parts = entry.saved ? [entry.saved, ...entry.since] : entry.since;
      entry.since = [];
      entry.saved = parts.length === 1 ? parts[0]! : Y.mergeUpdates(parts);
      if (this.memoryOnly(docId)) await this.store.deleteDoc(docId).catch(() => {});
      else await this.store.putDoc(docId, entry.saved).catch(() => {});
    }
  }
}
