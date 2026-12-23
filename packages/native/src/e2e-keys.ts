/**
 * A device's side of encrypted teamspaces, for one workspace: its scope keys (in memory
 * only), sealing what it writes, opening what it's sent, and the key chores the server
 * asks of members (the first key, handing keys to teammates' devices, rotating). The same
 * code runs in the desktop's hub (the addon) and the web app (WASM): the host gives it the
 * core, its device, and a way to call the server's REST API.
 *
 * Trust: an envelope opens only for this device and is signed by its maker; who may hand
 * keys out to whom is the server's to check (see `apps/server/src/e2e/routes.ts`), and
 * sealed updates are signed by their author's device and bound to their workspace and doc.
 */
import type { Device, Keyring, ScopeKey, SecureCore } from './types';
import { errorCode } from './types';

export interface E2eApi {
  request<T = unknown>(
    method: 'GET' | 'POST' | 'PUT' | 'DELETE',
    path: string,
    body?: unknown,
  ): Promise<{ status: number; body: T }>;
}

/** A scope as sync's `access` says (`flags` bit 0: encrypted). */
export interface E2eScope {
  id: string;
  role: string;
  flags?: number;
}

export const isEncrypted = (scope: { flags?: number }) => ((scope.flags ?? 0) & 1) === 1;

/** What became of a sealed doc's bytes from the server. */
export interface Opened {
  /** The Yjs updates inside, in order. */
  updates: Uint8Array[];
  /** Sealed updates with no key here yet (for their epoch): keep them, and try again later. */
  locked: Uint8Array[];
  /** How many were refused (forged, bound elsewhere, broken). */
  broken: number;
  /** The scope they're sealed in (signed, and bound to this doc), if any could be checked. */
  scope: string | null;
}

interface KeysResponse {
  epoch: number;
  needsRotation: boolean;
  envelopes: { epoch: number; envelope: string }[];
}

interface PendingResponse {
  epoch: number;
  devices: { id: string; publicKeys: string }[];
}

/** A plain Uint8Array (the addon hands back Buffers). */
const plain = (b: Uint8Array) =>
  Object.getPrototypeOf(b) === Uint8Array.prototype
    ? b
    : new Uint8Array(b.buffer, b.byteOffset, b.byteLength);

// Base64 without Buffer (the browser too).
function toBase64(bytes: Uint8Array): string {
  let text = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    text += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(text);
}
function fromBase64(text: string): Uint8Array {
  const raw = atob(text);
  const out = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
  return out;
}

export class E2eKeys {
  readonly ring: Keyring;
  /** The server's current epoch of each encrypted scope (as last asked). */
  private readonly epochs = new Map<string, number>();
  private deviceId: string | null = null;
  private refreshing: Promise<void> | null = null;
  private again = false;

  constructor(
    private readonly core: SecureCore,
    private readonly device: Device,
    readonly workspaceId: string,
    private readonly api: E2eApi,
    private readonly options: {
      /** This device's name, as shown in Settings → Security. */
      name: string;
      log?: (line: string) => void;
    },
  ) {
    this.ring = new core.Keyring();
  }

  private log(line: string) {
    this.options.log?.(`e2e ${this.workspaceId}: ${line}`);
  }

  /** Register this device with the server (the same keys: the same device). Its id. */
  async register(): Promise<string> {
    if (this.deviceId) return this.deviceId;
    const res = await this.api.request<{ device: { id: string } }>('POST', '/api/devices', {
      publicKeys: toBase64(this.device.publicKeys),
      name: this.options.name,
    });
    if (res.status !== 200 && res.status !== 201) {
      throw new Error(`Couldn’t register this device (${res.status})`);
    }
    this.deviceId = res.body.device.id;
    return this.deviceId;
  }

  /** Is there a key to seal with for this scope now? */
  canSeal(scopeId: string): boolean {
    const epoch = this.epochs.get(scopeId);
    return epoch !== undefined && !!this.ring.get(scopeId, epoch);
  }

  /** Scopes this device has no current key for (waiting for a teammate, or the recovery key). */
  waiting(scopes: readonly E2eScope[]): string[] {
    return scopes.filter((s) => isEncrypted(s) && !this.canSeal(s.id)).map((s) => s.id);
  }

  /**
   * Bring keys up to date for these scopes (one run at a time; a call during a run makes
   * one more after it): fetch this device's envelopes, make the first key of a new scope,
   * rotate one that needs it (full access), and hand the current key to teammates'
   * devices still waiting.
   */
  refresh(scopes: readonly E2eScope[]): Promise<void> {
    if (this.refreshing) {
      this.again = true;
      return this.refreshing;
    }
    this.refreshing = (async () => {
      try {
        do {
          this.again = false;
          await this.run(scopes);
        } while (this.again);
      } finally {
        this.refreshing = null;
      }
    })();
    return this.refreshing;
  }

  private async run(scopes: readonly E2eScope[]): Promise<void> {
    const encrypted = scopes.filter(isEncrypted);
    for (const known of [...this.epochs.keys()]) {
      if (!encrypted.some((s) => s.id === known)) {
        this.epochs.delete(known);
        this.ring.removeScope(known);
      }
    }
    if (encrypted.length === 0) return;
    const deviceId = await this.register();
    for (const scope of encrypted) {
      try {
        await this.refreshScope(scope, deviceId);
      } catch (error) {
        this.log(`keys for ${scope.id}: ${String(error)}`);
      }
    }
  }

  private base(scopeId: string) {
    return `/api/workspaces/${this.workspaceId}/scopes/${scopeId}`;
  }

  private async refreshScope(scope: E2eScope, deviceId: string): Promise<void> {
    const full = scope.role === 'full';
    const res = await this.api.request<KeysResponse>(
      'GET',
      `${this.base(scope.id)}/keys?device=${deviceId}`,
    );
    if (res.status !== 200) throw new Error(`keys: ${res.status}`);
    const { epoch, needsRotation, envelopes } = res.body;
    this.epochs.set(scope.id, epoch);
    for (const e of envelopes) {
      if (this.ring.get(scope.id, e.epoch)) continue;
      try {
        const opened = this.core.openEnvelope(this.device, fromBase64(e.envelope));
        if (opened.key.scope === scope.id && opened.key.epoch === e.epoch)
          this.ring.insert(opened.key);
      } catch (error) {
        this.log(`an envelope for ${scope.id} didn’t open (${errorCode(error) ?? error})`);
      }
    }
    // A new teamspace's first key: made by someone with full access (the server takes the
    // first one only, so two devices racing can't both).
    if (!this.ring.get(scope.id, epoch) && full && epoch === 1 && envelopes.length === 0) {
      const key = this.core.ScopeKey.generate(scope.id, 1);
      const made = await this.handOut(scope.id, 1, key, [
        { id: deviceId, publicKeys: this.device.publicKeys },
      ]);
      if (made) this.ring.insert(key);
    }
    let current = this.ring.get(scope.id, epoch) ?? null;
    if (needsRotation && full && current) current = await this.rotate(scope.id, current, deviceId);
    if (current) await this.handOutPending(scope.id, current);
  }

  /** The next key: sealed to this device first (the rest get it as pending devices). */
  private async rotate(scopeId: string, current: ScopeKey, deviceId: string): Promise<ScopeKey> {
    const next = current.rotate();
    const envelope = this.core.sealEnvelope(this.device, this.device.publicKeys, next);
    const res = await this.api.request('POST', `${this.base(scopeId)}/rotate`, {
      from: current.epoch,
      envelopes: [{ deviceId, envelope: toBase64(envelope) }],
    });
    if (res.status !== 200) {
      this.log(`rotating ${scopeId}: ${res.status}`);
      return current;
    }
    this.ring.insert(next);
    this.epochs.set(scopeId, next.epoch);
    this.log(`made key ${next.epoch} of ${scopeId}`);
    return next;
  }

  /**
   * Hand keys to readers' devices still without the current one: every epoch this device
   * holds (a new member reads what was written before too; the server keeps what's there).
   */
  private async handOutPending(scopeId: string, key: ScopeKey): Promise<void> {
    const res = await this.api.request<PendingResponse>(
      'GET',
      `${this.base(scopeId)}/pending-devices`,
    );
    if (res.status !== 200 || res.body.epoch !== key.epoch || res.body.devices.length === 0) return;
    const devices = res.body.devices.map((d) => ({
      id: d.id,
      publicKeys: fromBase64(d.publicKeys),
    }));
    for (let epoch = 1; epoch <= key.epoch; epoch++) {
      const held = this.ring.get(scopeId, epoch);
      if (held) await this.handOut(scopeId, epoch, held, devices);
    }
  }

  private async handOut(
    scopeId: string,
    epoch: number,
    key: ScopeKey,
    devices: { id: string; publicKeys: Uint8Array }[],
  ): Promise<boolean> {
    const envelopes: { deviceId: string; envelope: string }[] = [];
    for (const d of devices) {
      try {
        envelopes.push({
          deviceId: d.id,
          envelope: toBase64(this.core.sealEnvelope(this.device, d.publicKeys, key)),
        });
      } catch {
        // Malformed keys: skip that device.
      }
    }
    if (envelopes.length === 0) return false;
    const res = await this.api.request('POST', `${this.base(scopeId)}/keys`, { epoch, envelopes });
    if (res.status !== 200) {
      this.log(`handing out ${scopeId}: ${res.status}`);
      return false;
    }
    return true;
  }

  /** The key to seal with now for a scope, if this device has it. */
  currentKey(scopeId: string): ScopeKey | null {
    const epoch = this.epochs.get(scopeId);
    return (epoch === undefined ? null : this.ring.get(scopeId, epoch)) ?? null;
  }

  /** Every key this device has for a scope, newest first. */
  keysOf(scopeId: string): ScopeKey[] {
    const out: ScopeKey[] = [];
    const newest = this.ring.current(scopeId)?.epoch ?? 0;
    for (let epoch = newest; epoch >= 1; epoch--) {
      const key = this.ring.get(scopeId, epoch);
      if (key) out.push(key);
    }
    return out;
  }

  /** Seal an update of `docId` (in encrypted scope `scopeId`), or null without a key. */
  seal(docId: string, scopeId: string, update: Uint8Array): Uint8Array | null {
    const epoch = this.epochs.get(scopeId);
    const key = epoch === undefined ? null : this.ring.get(scopeId, epoch);
    if (!key) return null;
    return plain(this.core.sealUpdate(this.device, key, this.workspaceId, docId, update));
  }

  /**
   * Open a sealed doc's bytes from the server: a bundle (`0xB1 | u32 count | (u32 len |
   * sealed)*`, how the server always sends them), or one sealed update (as kept locked).
   */
  open(docId: string, data: Uint8Array): Opened {
    const result: Opened = { updates: [], locked: [], broken: 0, scope: null };
    let items: Uint8Array[];
    try {
      items = this.core.unbundle(data);
    } catch {
      result.broken++;
      return result;
    }
    for (const sealed of items) {
      try {
        const opened = this.core.openUpdate(this.ring, this.workspaceId, docId, sealed);
        result.updates.push(plain(opened.update));
        result.scope ??= opened.header.scope;
      } catch (error) {
        if (errorCode(error) !== 'WS_NO_KEY') {
          result.broken++;
          continue;
        }
        // No key yet: still check it's genuine (signed, for this doc) before keeping it.
        try {
          result.scope ??= this.core.verifyUpdate(this.workspaceId, docId, sealed).scope;
          result.locked.push(plain(sealed));
        } catch {
          result.broken++;
        }
      }
    }
    return result;
  }

  /** Is a key refresh running (sealing waits for it: the epoch may be about to change)? */
  get busy(): boolean {
    return this.refreshing !== null;
  }

  /** Is `data` a bundle of sealed updates (how the server sends a sealed doc)? */
  isBundle(data: Uint8Array): boolean {
    if (data[0] !== 0xb1) return false;
    try {
      this.core.unbundle(data);
      return true;
    } catch {
      return false;
    }
  }
}
