/**
 * End-to-end encrypted teamspaces in the browser.
 *
 * The secure core's WASM build is fetched only once the person has an encrypted teamspace
 * (`setScopes`). This browser is a device of its own: its 64-byte secret is kept in the
 * workspace's IndexedDB, encrypted by a WebCrypto AES-GCM key that can't be exported (kept
 * there too, so script on the page can use it but never read it out). Scope keys live in
 * memory only. `codec` seals what the `PartialClient` sends and opens what it gets for the
 * docs of encrypted scopes; those docs are never written to the browser's storage
 * (`memoryOnly`).
 */
import type { SecureCore } from '@workspace/native';
import { E2eKeys, isEncrypted, type E2eApi, type E2eScope } from '@workspace/native/e2e-keys';
import { fromWasmBindings } from '@workspace/native/wasm-bindings';
import type { PartialCodec } from '@workspace/sync';
import * as Y from 'yjs';
import type { OfflineStore } from './offline';

/** The `--target web` build, where `build:native` puts it (absent: encryption unavailable). */
const builds = import.meta.glob('../../../packages/native/dist/wasm-web/ws_wasm.js');

/** Was the secure core built into this app? */
export const secureCoreBuilt = Object.keys(builds).length > 0;

const DEVICE_KEY = 'e2eDevice';

interface KeptDevice {
  key: CryptoKey;
  iv: Uint8Array<ArrayBuffer>;
  data: ArrayBuffer;
}

async function loadCore(): Promise<SecureCore | null> {
  const load = Object.values(builds)[0];
  if (!load) return null;
  const mod = (await load()) as { default: () => Promise<unknown> };
  await mod.default();
  return fromWasmBindings(mod);
}

/** This browser's device secret: made once, kept encrypted under a key that can't leave. */
async function deviceSecret(store: OfflineStore): Promise<Uint8Array> {
  const kept = await store.get<KeptDevice>(DEVICE_KEY);
  if (kept) {
    return new Uint8Array(
      await crypto.subtle.decrypt({ name: 'AES-GCM', iv: kept.iv }, kept.key, kept.data),
    );
  }
  const key = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, [
    'encrypt',
    'decrypt',
  ]);
  const secret = crypto.getRandomValues(new Uint8Array(64));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const data = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, secret);
  await store.put(DEVICE_KEY, { key, iv, data } satisfies KeptDevice);
  return secret;
}

/**
 * Is this how the server sends a sealed doc (`0xB1 | u32 count | (u32 len | sealed)*`,
 * exactly)? Checked without the core, which may not be loaded yet.
 */
export function looksLikeBundle(data: Uint8Array): boolean {
  if (data.length < 5 || data[0] !== 0xb1) return false;
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const count = view.getUint32(1);
  let at = 5;
  for (let i = 0; i < count; i++) {
    if (at + 4 > data.length) return false;
    at += 4 + view.getUint32(at);
    if (at > data.length) return false;
  }
  return at === data.length;
}

function browserName(): string {
  const ua = navigator.userAgent;
  const browser = /Firefox\//.test(ua)
    ? 'Firefox'
    : /Edg\//.test(ua)
      ? 'Edge'
      : /Chrome\//.test(ua)
        ? 'Chrome'
        : /Safari\//.test(ua)
          ? 'Safari'
          : 'Browser';
  const os = /Windows/.test(ua)
    ? 'Windows'
    : /Mac OS/.test(ua)
      ? 'macOS'
      : /Android/.test(ua)
        ? 'Android'
        : /Linux/.test(ua)
          ? 'Linux'
          : '';
  return os ? `${browser} on ${os}` : browser;
}

export interface WebE2eStatus {
  /** Encrypted scopes this browser has no key for yet. */
  waiting: string[];
  /** Open docs with updates it can't read yet. */
  locked: number;
  /** Updates refused (forged or broken). */
  broken: number;
  error: string | null;
}

const api: E2eApi = {
  async request(method, path, body) {
    const response = await fetch(path, {
      method,
      credentials: 'same-origin',
      headers: {
        accept: 'application/json',
        'x-workspace-client': 'web',
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: response.status, body: await response.json().catch(() => null) };
  },
};

export class WebE2e {
  private keys: E2eKeys | null = null;
  private starting: Promise<void> | null = null;
  private scopes: E2eScope[] = [];
  /** Docs' scopes, as their sealed updates prove them. */
  private readonly docScopes = new Map<string, string>();
  /** Docs the server sent sealed. */
  private readonly sealedDocs = new Set<string>();
  /** Open docs with updates waiting for a key. */
  private readonly locked = new Set<string>();
  private broken = 0;
  private error: string | null = null;
  private readonly listeners = new Set<() => void>();

  constructor(
    private readonly store: OfflineStore | null,
    private readonly workspaceId: string,
    /** The scope the app places a doc in (its trees). */
    private readonly resolveScope: (docId: string) => string | null,
    private readonly client: {
      resend(): void;
      reload(docIds: readonly string[]): void;
    },
  ) {}

  /** The person's scopes changed: the core is loaded once one is encrypted. */
  setScopes(scopes: readonly E2eScope[]): void {
    this.scopes = [...scopes];
    if (!scopes.some(isEncrypted)) return;
    if (this.keys) void this.refresh();
    else void this.start();
  }

  /** A notification about keys (handed out, rotated): fetch them again. */
  keysMoved(): void {
    if (this.keys) void this.refresh();
  }

  /** Is this doc in an encrypted scope (kept in memory only)? */
  isSealed(docId: string): boolean {
    if (this.sealedDocs.has(docId)) return true;
    const scope = this.docScopes.get(docId) ?? this.resolveScope(docId);
    return !!scope && this.scopes.some((s) => s.id === scope && isEncrypted(s));
  }

  status(): WebE2eStatus {
    return {
      waiting: this.keys
        ? this.keys.waiting(this.scopes)
        : this.scopes.filter(isEncrypted).map((s) => s.id),
      locked: this.locked.size,
      broken: this.broken,
      error: this.error,
    };
  }

  onChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  readonly codec: PartialCodec = {
    seal: (docId, update, given) => {
      const scope = given ?? this.docScopes.get(docId) ?? this.resolveScope(docId);
      const encrypted = !!scope && this.scopes.some((s) => s.id === scope && isEncrypted(s));
      if (encrypted) return this.keys?.seal(docId, scope, update) ?? null;
      // Sealed on the server, but where it goes isn't known yet: it waits.
      if (this.sealedDocs.has(docId)) return null;
      return update;
    },
    open: (docId, data) => {
      if (!looksLikeBundle(data)) return data;
      this.sealedDocs.add(docId);
      if (!this.keys) {
        this.locked.add(docId);
        this.changed();
        return null;
      }
      const opened = this.keys.open(docId, data);
      if (opened.scope) this.docScopes.set(docId, opened.scope);
      this.broken += opened.broken;
      // A doc leaves `locked` only when `refresh` asks for it again: an update that opens
      // now doesn't bring back the earlier ones that didn't.
      if (opened.locked.length > 0) this.locked.add(docId);
      this.changed();
      const valid = opened.updates.filter((u) => {
        try {
          Y.decodeUpdate(u);
          return true;
        } catch {
          this.broken++;
          return false;
        }
      });
      if (valid.length === 0) return null;
      return valid.length === 1 ? valid[0]! : Y.mergeUpdates(valid);
    },
  };

  private changed() {
    for (const listener of this.listeners) listener();
  }

  private start(): Promise<void> {
    this.starting ??= (async () => {
      if (!this.store) throw new Error('This browser can’t keep this site’s data.');
      const core = await loadCore();
      if (!core) throw new Error('Encryption isn’t built into this app.');
      const device = core.Device.fromSecret(await deviceSecret(this.store));
      const keys = new E2eKeys(core, device, this.workspaceId, api, { name: browserName() });
      await keys.register();
      this.keys = keys;
      await this.refresh();
    })().catch((error: unknown) => {
      this.error = error instanceof Error ? error.message : String(error);
      this.starting = null;
      this.changed();
    });
    return this.starting;
  }

  private async refresh(): Promise<void> {
    const keys = this.keys;
    if (!keys) return;
    try {
      await keys.refresh(this.scopes);
      this.error = null;
    } catch (error) {
      this.error = error instanceof Error ? error.message : String(error);
    }
    // What waited for a key goes; docs that couldn't be read are asked for again (whole:
    // what still can't be opened puts them back).
    this.client.resend();
    const locked = [...this.locked];
    this.locked.clear();
    if (locked.length > 0) this.client.reload(locked);
    this.changed();
  }
}
