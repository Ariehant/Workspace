/**
 * The secure core's API, the same whether it comes from the napi addon (desktop main
 * process, hub, server) or WASM (browser). Bytes are `Uint8Array`s (a Node `Buffer` is
 * one). Secret material stays inside Rust objects: a scope key or file key never appears
 * as bytes in JavaScript, only sealed (an envelope, a wrapped file key, a recovery backup).
 *
 * Errors are thrown as `Error`s whose message starts with a stable code:
 * `WS_MALFORMED`, `WS_UNSUPPORTED`, `WS_DECRYPT`, `WS_BAD_SIGNATURE`, `WS_WRONG_CONTEXT`,
 * `WS_NO_KEY`, `WS_TOO_LARGE`, `WS_OUT_OF_RANGE`, `WS_RANDOM`, `WS_FINISHED`, `WS_INTERNAL`.
 */

export interface Device {
  /** The 64-byte secret, to keep wrapped (OS keyring, WebCrypto) between runs. */
  secret(): Uint8Array;
  /** The 64 bytes others seal to: Ed25519 then X25519. */
  readonly publicKeys: Uint8Array;
  /** 12 groups of 5 digits that two people can compare. */
  readonly safetyCode: string;
}

export interface ScopeKey {
  readonly scope: string;
  readonly epoch: number;
  /** A fresh key for the next epoch (after someone lost access). */
  rotate(): ScopeKey;
}

export interface Keyring {
  insert(key: ScopeKey): void;
  readonly size: number;
  /** The newest epoch's key for a scope, if any. */
  current(scope: string): ScopeKey | null | undefined;
  get(scope: string, epoch: number): ScopeKey | null | undefined;
  removeScope(scope: string): void;
}

export interface OpenedEnvelope {
  readonly key: ScopeKey;
  /** The Ed25519 key of the device that sealed it: check it may hand out this scope's keys. */
  readonly sender: Uint8Array;
}

export interface UpdateHeader {
  readonly scope: string;
  readonly epoch: number;
  /** The author device's Ed25519 key. */
  readonly author: Uint8Array;
}

export interface Bundler {
  push(sealed: Uint8Array): void;
  finish(): Uint8Array;
}

export interface FileKey {
  /** Wrapped under `scope`, bound to the file's 32-byte id. */
  wrap(scope: ScopeKey, fileId: Uint8Array): Uint8Array;
}

export interface FileIdHasher {
  update(bytes: Uint8Array): void;
  /** The 32-byte keyed id. */
  finish(): Uint8Array;
}

/** Encrypts or decrypts a file pushed in pieces (holds at most one 64 KiB chunk). */
export interface FileStream {
  push(bytes: Uint8Array): Uint8Array;
  finish(): Uint8Array;
}

export interface RecoveryKey {
  /** The printable key, to show once. */
  reveal(): string;
  wrap(secret: Uint8Array): Uint8Array;
  unwrap(blob: Uint8Array): Uint8Array;
  sealKeyring(ring: Keyring): Uint8Array;
  openKeyring(blob: Uint8Array): Keyring;
}

export interface SecureCore {
  /** `addon` (napi, native code) or `wasm`. */
  readonly kind: 'addon' | 'wasm';
  Device: { generate(): Device; fromSecret(secret: Uint8Array): Device };
  ScopeKey: { generate(scope: string, epoch: number): ScopeKey };
  Keyring: new () => Keyring;
  Bundler: new () => Bundler;
  FileKey: {
    generate(): FileKey;
    unwrap(ring: Keyring, fileId: Uint8Array, wrapped: Uint8Array): FileKey;
  };
  FileIdHasher: new (scope: ScopeKey) => FileIdHasher;
  FileSealer: new (key: FileKey) => FileStream;
  FileOpener: new (key: FileKey) => FileStream;
  RecoveryKey: { generate(): RecoveryKey; parse(text: string): RecoveryKey };
  sealEnvelope(sender: Device, recipientPublicKeys: Uint8Array, key: ScopeKey): Uint8Array;
  openEnvelope(me: Device, sealed: Uint8Array): OpenedEnvelope;
  sealUpdate(
    author: Device,
    key: ScopeKey,
    workspace: string,
    doc: string,
    update: Uint8Array,
  ): Uint8Array;
  /** Checks the signature and binding without any key (what the server can do). */
  verifyUpdate(workspace: string, doc: string, sealed: Uint8Array): UpdateHeader;
  openUpdate(
    ring: Keyring,
    workspace: string,
    doc: string,
    sealed: Uint8Array,
  ): { header: UpdateHeader; update: Uint8Array };
  /** The sealed updates in a bundle (or a lone sealed update). */
  unbundle(sealed: Uint8Array): Uint8Array[];
  sealedFileLength(plain: number): number;
  isClientMessage(bytes: Uint8Array): boolean;
  isServerMessage(bytes: Uint8Array): boolean;
}

/** The addon also has the Argon2id app lock (the browser uses WebCrypto instead). */
export interface NodeSecureCore extends SecureCore {
  readonly kind: 'addon';
  lockWrap(passphrase: Uint8Array, secret: Uint8Array): Uint8Array;
  lockUnwrap(passphrase: Uint8Array, blob: Uint8Array): Uint8Array;
}

/** The error code at the start of a secure-core error's message, if it is one. */
export function errorCode(error: unknown): string | null {
  const message = error instanceof Error ? error.message : '';
  const match = /^(WS_[A-Z_]+):/.exec(message);
  return match ? match[1]! : null;
}
