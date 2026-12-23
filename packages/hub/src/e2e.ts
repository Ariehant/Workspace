/**
 * Encrypted teamspaces at the hub's edge with the server (`Upstream`): the apps on this
 * computer and the hub's own log keep plain Yjs, and only what crosses to the server is
 * sealed. Going out, an update of a doc in an encrypted scope is sealed under the scope's
 * current key (signed by this computer's device); coming in, the server's bundles of sealed
 * updates are opened, checked to be Yjs, and merged before they reach the log.
 *
 * The secure core (the addon) loads only when an encrypted scope shows up; scope keys stay
 * in memory (`E2eKeys`). A sealed update that arrives before its key is kept on disk, still
 * sealed (`HubStore.keepLocked`), and opened once the key comes.
 *
 * Attachments a doc of an encrypted scope shows (its state holds the file's content hash,
 * as the server's indexer finds them) go up sealed (`sealFile`): under the id
 * `e2e-<keyed hash of the plain id>` (so a teammate's hub, which has the doc, can work it
 * out), as `u16 length | wrapped file key | STREAM(u32 length | {name, mime} | bytes)`. The
 * name and type are inside; a file fetched back is checked against its content hash.
 */
import { existsSync } from 'node:fs';
import type { FileStream, ScopeKey, SecureCore } from '@workspace/native';
import { E2eKeys, isEncrypted, type E2eApi, type E2eScope } from '@workspace/native/e2e-keys';
import { addonCandidates, addonError, loadAddon } from '@workspace/native/node';
import * as Y from 'yjs';
import type { HubStore } from './store';

/** Is the secure core here to load (without loading it)? */
export function secureCoreAvailable(): boolean {
  return addonCandidates().some((path) => existsSync(path));
}

export interface E2eStatus {
  /** Encrypted scopes this computer has no key for yet (a teammate's device hands it over). */
  waiting: string[];
  /** Changes made here that wait for a key before they can go. */
  held: number;
  /** Updates from the server that wait for a key before they can be read. */
  locked: number;
  /** Updates from the server refused as forged or broken (since the hub started). */
  broken: number;
  /** Why encrypted teamspaces can't be used on this computer, if they can't. */
  error: string | null;
}

interface Item {
  docId: string;
  update: Uint8Array;
}

/** Roles that may change a scope's docs (`ScopeRole`). */
const WRITERS = new Set(['full', 'edit', 'content', 'create']);
/** A change refused (the key had just changed) is sent again this many times at most. */
const MAX_RESENDS = 3;
const LOCKED_PAGE = 200;
const EMPTY_DOC = Y.encodeStateAsUpdate(new Y.Doc());
const HASH = /[0-9a-f]{64}/g;
/** How long the attachments-to-scopes map is reused (a sync's uploads, one after another). */
const FILE_SCOPES_MS = 5_000;

const hex = (bytes: Uint8Array) => Buffer.from(bytes).toString('hex');

/** A sealed attachment going up: its id on the server, and its bytes as they're read. */
export interface SealedUpload {
  id: string;
  /** The bytes to send before the file's own (wrapped key, then the sealed name and type). */
  head: Uint8Array;
  sealer: FileStream;
}

/** Where to look for a sealed attachment (one per key this device has for its scope). */
export interface SealedCandidate {
  id: string;
  open(wrapped: Uint8Array): FileStream;
}

function isYjs(update: Uint8Array): boolean {
  try {
    Y.decodeUpdate(update);
    return true;
  } catch {
    return false;
  }
}

export class UpstreamE2e {
  private keys: E2eKeys | null = null;
  private core: SecureCore | null = null;
  private fileScopes: { at: number; map: Map<string, string> } | null = null;
  private failure: string | null = null;
  /** The first unsent row held back for want of a key (the rows after it wait behind it). */
  heldFrom: number | null = null;
  /**
   * The server sent this connection its scopes: a doc placed in a scope not among them is
   * in none this device knows (send it as it is; the server decides). Before that, the
   * scope may be a teamspace made since the last sync: wait.
   */
  accessSeen = false;
  private broken = 0;
  private readonly resends = new Map<string, number>();
  /** Plain changes the server refused, to send again after the doc is reset. */
  private readonly toResend = new Map<string, Uint8Array[]>();

  constructor(
    private readonly store: HubStore,
    readonly workspaceId: string,
    private readonly secret: Uint8Array,
    private readonly deviceName: string,
    private readonly api: E2eApi,
    private readonly log: (line: string) => void,
  ) {}

  /** The keys, loading the secure core the first time; null if it won't load. */
  private ensure(): E2eKeys | null {
    if (this.keys || this.failure) return this.keys;
    const core = loadAddon();
    if (!core) {
      this.failure = addonError() ?? 'The secure core isn’t available.';
      this.log(`e2e ${this.workspaceId}: ${this.failure}`);
      return null;
    }
    this.core = core;
    this.keys = new E2eKeys(core, core.Device.fromSecret(this.secret), this.workspaceId, this.api, {
      name: this.deviceName,
      log: this.log,
    });
    return this.keys;
  }

  /** A key refresh is running: sealing waits for it (the epoch may be changing). */
  get busy(): boolean {
    return this.keys?.busy ?? false;
  }

  /**
   * Bring the keys up to date for these scopes (when one is encrypted), then open what was
   * waiting for them: the updates to add to the log.
   */
  async refresh(scopes: readonly E2eScope[]): Promise<Item[]> {
    if (!this.keys && !scopes.some(isEncrypted)) return [];
    const keys = this.ensure();
    if (!keys) return [];
    await keys.refresh(scopes);
    return this.openLocked(keys);
  }

  /**
   * Outgoing: rows of encrypted scopes' docs sealed, the rest as they are. Stops at the first
   * row with no key to seal it (the outbox is acknowledged up to the highest row sent, so
   * none may be skipped); `heldFrom` says where.
   */
  seal(
    rows: readonly { seq: number; docId: string; data: Uint8Array }[],
    scopes: readonly E2eScope[],
  ): { localId: number; docId: string; update: Uint8Array }[] {
    const encrypted = new Set(scopes.filter(isEncrypted).map((s) => s.id));
    const known = new Set(scopes.map((s) => s.id));
    const out: { localId: number; docId: string; update: Uint8Array }[] = [];
    this.heldFrom = null;
    for (const row of rows) {
      const scope = this.store.docScope(this.workspaceId, row.docId);
      if (scope !== null && !known.has(scope) && !this.accessSeen) {
        this.heldFrom = row.seq;
        break;
      }
      if (scope === null || !encrypted.has(scope)) {
        out.push({ localId: row.seq, docId: row.docId, update: row.data });
        continue;
      }
      const keys = this.ensure();
      const sealed = keys && !keys.busy ? keys.seal(row.docId, scope, row.data) : null;
      if (!sealed) {
        this.heldFrom = row.seq;
        break;
      }
      out.push({ localId: row.seq, docId: row.docId, update: sealed });
    }
    return out;
  }

  /** Incoming: sealed docs' bundles opened (what can't be yet is kept); plain ones as they are. */
  open(items: readonly Item[]): Item[] {
    const out: Item[] = [];
    for (const item of items) {
      const update = this.openState(item.docId, item.update);
      if (update) out.push({ docId: item.docId, update });
    }
    return out;
  }

  /**
   * A doc's bytes from the server, as Yjs: a bundle opened and merged (null if nothing in it
   * can be read yet), anything else as it is.
   */
  openState(docId: string, data: Uint8Array): Uint8Array | null {
    // A Yjs update starts with its count of clients: 0xB1 only past 176 of them.
    if (data[0] !== 0xb1) return data;
    const keys = this.ensure();
    if (!keys || !keys.isBundle(data)) {
      if (isYjs(data)) return data;
      this.broken++;
      return null;
    }
    const opened = keys.open(docId, data);
    if (opened.scope) this.store.learnDocScope(this.workspaceId, docId, opened.scope);
    this.store.keepLocked(
      this.workspaceId,
      opened.locked.map((sealed) => ({ docId, data: sealed })),
    );
    return this.merge(docId, opened.updates, opened.broken);
  }

  /** The server's copy of a doc that replaces this computer's (after a refusal). */
  resetState(docId: string, state: Uint8Array): Uint8Array {
    return this.openState(docId, state) ?? EMPTY_DOC;
  }

  private merge(docId: string, updates: Uint8Array[], broken: number): Uint8Array | null {
    const valid = updates.filter(isYjs);
    const bad = broken + updates.length - valid.length;
    if (bad > 0) {
      this.broken += bad;
      this.log(`e2e ${this.workspaceId}: refused ${bad} sealed update(s) of ${docId}`);
    }
    if (valid.length === 0) return null;
    return valid.length === 1 ? valid[0]! : Y.mergeUpdates(valid);
  }

  /** Locked updates that open now: dropped from the inbox, returned for the log. */
  private openLocked(keys: E2eKeys): Item[] {
    const out: Item[] = [];
    let after = 0;
    for (;;) {
      const page = this.store.locked(this.workspaceId, after, LOCKED_PAGE);
      if (page.length === 0) break;
      const done: number[] = [];
      for (const row of page) {
        after = row.id;
        const opened = keys.open(row.docId, row.data);
        if (opened.locked.length > 0) continue;
        done.push(row.id);
        const update = this.merge(row.docId, opened.updates, opened.broken);
        if (update) out.push({ docId: row.docId, update });
      }
      this.store.dropLocked(this.workspaceId, done);
    }
    return out;
  }

  /**
   * The server refused changes. In an encrypted scope this user may write, that's most
   * likely a key that changed meanwhile: keep them, to send again (sealed under the new key)
   * once the server's copy has replaced the doc. True if any were kept (refresh the keys).
   */
  denied(
    items: readonly { localId: number; docId: string }[],
    scopes: readonly E2eScope[],
  ): boolean {
    const writable = new Set(
      scopes.filter((s) => isEncrypted(s) && WRITERS.has(s.role)).map((s) => s.id),
    );
    if (writable.size === 0) return false;
    let kept = false;
    const rows = this.store.rowsAt(
      this.workspaceId,
      items.map((i) => i.localId),
    );
    for (const row of rows) {
      const scope = this.store.docScope(this.workspaceId, row.docId);
      if (!scope || !writable.has(scope)) continue;
      if ((this.resends.get(row.docId) ?? 0) >= MAX_RESENDS) continue;
      const list = this.toResend.get(row.docId) ?? [];
      list.push(row.data);
      this.toResend.set(row.docId, list);
      kept = true;
    }
    return kept;
  }

  /** The refused changes of a doc to send again, now that it's been reset (once each). */
  takeResend(docId: string): Uint8Array[] {
    const list = this.toResend.get(docId) ?? [];
    this.toResend.delete(docId);
    if (list.length > 0) this.resends.set(docId, (this.resends.get(docId) ?? 0) + 1);
    return list;
  }

  // --- Attachments ----------------------------------------------------------------------------

  /**
   * The encrypted scope an attachment belongs to: one whose doc shows it (its content hash
   * is in the doc's state). Null: in none (it goes as it is).
   */
  fileScope(fileId: string, scopes: readonly E2eScope[]): string | null {
    const hash = fileId.slice(0, 64);
    if (!/^[0-9a-f]{64}$/.test(hash)) return null;
    const encrypted = scopes.filter(isEncrypted).map((s) => s.id);
    if (encrypted.length === 0) return null;
    if (!this.fileScopes || Date.now() - this.fileScopes.at > FILE_SCOPES_MS) {
      const map = new Map<string, string>();
      for (const { docId, scope } of this.store.docsInScopes(this.workspaceId, encrypted)) {
        const state = this.store.docStateSync(this.workspaceId, docId);
        if (!state) continue;
        for (const found of Buffer.from(state).toString('latin1').match(HASH) ?? []) {
          map.set(found, scope);
        }
      }
      this.fileScopes = { at: Date.now(), map };
    }
    return this.fileScopes.map.get(hash) ?? null;
  }

  /** Forget the attachments-to-scopes map (docs changed). */
  filesChanged(): void {
    this.fileScopes = null;
  }

  /** A sealed attachment's id under a key: a keyed hash of its plain id. */
  private fileIdFor(key: ScopeKey, fileId: string): Uint8Array {
    const hasher = new this.core!.FileIdHasher(key);
    hasher.update(new TextEncoder().encode(fileId));
    return hasher.finish();
  }

  /** Seal an attachment of an encrypted scope (null: no key to seal with yet). */
  sealFile(
    fileId: string,
    scopeId: string,
    meta: { name: string; mime: string },
  ): SealedUpload | null {
    const keys = this.ensure();
    const key = keys?.currentKey(scopeId);
    if (!keys || !key || !this.core) return null;
    const id = this.fileIdFor(key, fileId);
    const fileKey = this.core.FileKey.generate();
    const wrapped = fileKey.wrap(key, id);
    const sealer = new this.core.FileSealer(fileKey);
    const info = new TextEncoder().encode(JSON.stringify(meta));
    const lead = new Uint8Array(4 + info.length);
    new DataView(lead.buffer).setUint32(0, info.length);
    lead.set(info, 4);
    const sealedLead = sealer.push(lead);
    const head = new Uint8Array(2 + wrapped.length + sealedLead.length);
    new DataView(head.buffer).setUint16(0, wrapped.length);
    head.set(wrapped, 2);
    head.set(sealedLead, 2 + wrapped.length);
    return { id: `e2e-${hex(id)}`, head, sealer };
  }

  /** Where a sealed attachment may be: one id per key this device has, newest first. */
  fileCandidates(fileId: string, scopeId: string): SealedCandidate[] {
    const keys = this.ensure();
    const core = this.core;
    if (!keys || !core) return [];
    return keys.keysOf(scopeId).map((key) => {
      const id = this.fileIdFor(key, fileId);
      return {
        id: `e2e-${hex(id)}`,
        open: (wrapped: Uint8Array) =>
          new core.FileOpener(core.FileKey.unwrap(keys.ring, id, wrapped)),
      };
    });
  }

  status(scopes: readonly E2eScope[]): E2eStatus {
    const encrypted = scopes.filter(isEncrypted);
    return {
      waiting: this.keys ? this.keys.waiting(encrypted) : encrypted.map((s) => s.id),
      held: this.heldFrom === null ? 0 : this.store.unsentCount(this.workspaceId, this.heldFrom),
      locked: this.store.lockedCount(this.workspaceId),
      broken: this.broken,
      error: this.failure,
    };
  }
}
