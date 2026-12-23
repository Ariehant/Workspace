/**
 * What the server checks of sealed updates and key envelopes, in plain TypeScript (Node's
 * own Ed25519): no scope key is needed, and the server never loads the secure core for it.
 * The formats are `native/crates/ws-crypto` (update.rs, envelope.rs, device.rs); the tests
 * check every case against the core itself.
 */
import { createHash, createPublicKey, verify as verifySignature } from 'node:crypto';

const UPDATE_VERSION = 1;
const ENVELOPE_VERSION = 1;
const ENVELOPE_SUITE = 1;
const SIG = 64;
const AUTHOR = 32;
const NONCE = 24;
const TAG = 16;
const MAX_ID_BYTES = 512;
/** The sync protocol's `MAX_UPDATE_BYTES`. */
export const MAX_SEALED_BYTES = 8 * 1024 * 1024;
const UPDATE_SIG_CONTEXT = new TextEncoder().encode('workspace-e2e-v1 update-sig');
const ENVELOPE_SIG_CONTEXT = new TextEncoder().encode('workspace-e2e-v1 envelope-sig');
const ENVELOPE_LENGTH_AFTER_HEADER = 32 + 48 + SIG;

export interface SealedHeader {
  scope: string;
  epoch: number;
  /** The author device's Ed25519 key. */
  author: Uint8Array;
}

export interface EnvelopeHeader {
  scope: string;
  epoch: number;
  /** The fingerprint of the device it's for (`deviceFingerprint`). */
  recipient: Uint8Array;
  /** The Ed25519 key of the device that made it. */
  sender: Uint8Array;
}

class Reader {
  at = 0;
  constructor(readonly bytes: Uint8Array) {}
  take(n: number): Uint8Array | null {
    if (this.at + n > this.bytes.byteLength) return null;
    const out = this.bytes.subarray(this.at, this.at + n);
    this.at += n;
    return out;
  }
  u8(): number | null {
    const b = this.take(1);
    return b ? b[0]! : null;
  }
  u32(): number | null {
    const b = this.take(4);
    return b ? new DataView(b.buffer, b.byteOffset, 4).getUint32(0) : null;
  }
  id(): string | null {
    const len = this.take(2);
    if (!len) return null;
    const n = (len[0]! << 8) | len[1]!;
    if (n > MAX_ID_BYTES) return null;
    const raw = this.take(n);
    if (!raw) return null;
    try {
      return new TextDecoder('utf-8', { fatal: true }).decode(raw);
    } catch {
      return null;
    }
  }
}

const encoder = new TextEncoder();

/** `u16 length | UTF-8` (ws-crypto's ids); null past the limit. */
function id(text: string): Uint8Array | null {
  const raw = encoder.encode(text);
  if (raw.byteLength === 0 || raw.byteLength > MAX_ID_BYTES) return null;
  const out = new Uint8Array(2 + raw.byteLength);
  out[0] = raw.byteLength >> 8;
  out[1] = raw.byteLength & 0xff;
  out.set(raw, 2);
  return out;
}

function concat(parts: Uint8Array[]): Uint8Array {
  let size = 0;
  for (const p of parts) size += p.byteLength;
  const out = new Uint8Array(size);
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.byteLength;
  }
  return out;
}

const keys = new Map<string, ReturnType<typeof createPublicKey>>();
function ed25519(publicKey: Uint8Array) {
  const hex = Buffer.from(publicKey).toString('hex');
  let key = keys.get(hex);
  if (!key) {
    key = createPublicKey({
      key: { kty: 'OKP', crv: 'Ed25519', x: Buffer.from(publicKey).toString('base64url') },
      format: 'jwk',
    });
    if (keys.size > 1000) keys.clear();
    keys.set(hex, key);
  }
  return key;
}

/** An Ed25519 signature check (false for a malformed key or signature, never a throw). */
export function verifyEd25519(
  publicKey: Uint8Array,
  message: Uint8Array,
  signature: Uint8Array,
): boolean {
  if (publicKey.byteLength !== 32 || signature.byteLength !== SIG) return false;
  try {
    return verifySignature(null, message, ed25519(publicKey), signature);
  } catch {
    return false;
  }
}

/**
 * A sealed update's outside, if its author's signature holds for this workspace and doc
 * (null otherwise). The caller checks the author is a device of someone who may write.
 */
export function verifySealedUpdate(
  workspace: string,
  doc: string,
  bytes: Uint8Array,
): SealedHeader | null {
  if (bytes.byteLength > MAX_SEALED_BYTES || bytes.byteLength < SIG) return null;
  const body = bytes.subarray(0, bytes.byteLength - SIG);
  const signature = bytes.subarray(bytes.byteLength - SIG);
  const r = new Reader(body);
  if (r.u8() !== UPDATE_VERSION) return null;
  const scope = r.id();
  if (!scope) return null;
  const epoch = r.u32();
  const author = r.take(AUTHOR);
  if (epoch === null || !author || !r.take(NONCE)) return null;
  if (body.byteLength - r.at < TAG) return null;
  const w = id(workspace);
  const d = id(doc);
  if (!w || !d) return null;
  if (!verifyEd25519(author, concat([UPDATE_SIG_CONTEXT, w, d, body]), signature)) return null;
  return { scope, epoch, author: Uint8Array.from(author) };
}

/** A key envelope's outside, if its sender's signature holds (null otherwise). */
export function verifyEnvelope(bytes: Uint8Array): EnvelopeHeader | null {
  if (bytes.byteLength < SIG) return null;
  const body = bytes.subarray(0, bytes.byteLength - SIG);
  const signature = bytes.subarray(bytes.byteLength - SIG);
  const r = new Reader(body);
  if (r.u8() !== ENVELOPE_VERSION || r.u8() !== ENVELOPE_SUITE) return null;
  const scope = r.id();
  const epoch = r.u32();
  const recipient = r.take(32);
  const sender = r.take(32);
  if (!scope || epoch === null || !recipient || !sender) return null;
  if (body.byteLength - r.at !== ENVELOPE_LENGTH_AFTER_HEADER - SIG) return null;
  if (!verifyEd25519(sender, concat([ENVELOPE_SIG_CONTEXT, body]), signature)) return null;
  return { scope, epoch, recipient: Uint8Array.from(recipient), sender: Uint8Array.from(sender) };
}

/** A device's fingerprint (what envelopes name their recipient by). */
export function deviceFingerprint(publicKeys: Uint8Array): Uint8Array {
  return new Uint8Array(
    createHash('sha256').update('workspace-device-v1').update(publicKeys.subarray(0, 64)).digest(),
  );
}

/** 12 groups of 5 digits, the same as the core's `Device.safetyCode`. */
export function safetyCode(publicKeys: Uint8Array): string {
  const digest = createHash('sha512')
    .update('workspace-safety-code-v1')
    .update(deviceFingerprint(publicKeys))
    .digest();
  const groups: string[] = [];
  for (let i = 0; i < 12; i++) {
    let n = 0n;
    for (const b of digest.subarray(i * 5, i * 5 + 5)) n = (n << 8n) | BigInt(b);
    groups.push(String(n % 100000n).padStart(5, '0'));
  }
  return groups.join(' ');
}
