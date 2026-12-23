/**
 * For tests of what only checks signatures (the server): devices, sealed updates and
 * envelopes in the core's formats, signed with real Ed25519 keys, but with random bytes
 * where the ciphertext goes. They pass `verifySealedUpdate`/`verifyEnvelope` (and the
 * core's own `verifyUpdate`), and open nowhere. No native build needed.
 */
import { generateKeyPairSync, randomBytes, sign, type KeyObject } from 'node:crypto';
import { deviceFingerprint } from './verify';

export interface TestSigner {
  /** Ed25519 then a (random) X25519 key: 64 bytes, as `Device.publicKeys`. */
  publicKeys: Uint8Array;
  signKey: Uint8Array;
  sign(message: Uint8Array): Uint8Array;
}

export function testSigner(): TestSigner {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const x = publicKey.export({ format: 'jwk' }).x!;
  const signKey = new Uint8Array(Buffer.from(x, 'base64url'));
  const publicKeys = new Uint8Array(64);
  publicKeys.set(signKey);
  publicKeys.set(randomBytes(32), 32);
  return { publicKeys, signKey, sign: (m) => signWith(privateKey, m) };
}

function signWith(key: KeyObject, message: Uint8Array): Uint8Array {
  return new Uint8Array(sign(null, message, key));
}

const enc = new TextEncoder();
function id(text: string): Uint8Array {
  const raw = enc.encode(text);
  return Uint8Array.from([raw.byteLength >> 8, raw.byteLength & 0xff, ...raw]);
}
function u32(n: number): Uint8Array {
  return Uint8Array.from([(n >>> 24) & 0xff, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff]);
}
function concat(...parts: Uint8Array[]): Uint8Array {
  return Uint8Array.from(Buffer.concat(parts));
}

/** A sealed update for `doc` in `workspace`, under `scope`'s key `epoch`, by `author`. */
export function testSealedUpdate(
  author: TestSigner,
  workspace: string,
  doc: string,
  scope: string,
  epoch: number,
  size = 32,
): Uint8Array {
  const body = concat(
    Uint8Array.of(1),
    id(scope),
    u32(epoch),
    author.signKey,
    randomBytes(24),
    randomBytes(size + 16),
  );
  const signed = concat(enc.encode('workspace-e2e-v1 update-sig'), id(workspace), id(doc), body);
  return concat(body, author.sign(signed));
}

/** A key envelope for `recipient` (its 64-byte public keys), from `sender`. */
export function testEnvelope(
  sender: TestSigner,
  recipient: Uint8Array,
  scope: string,
  epoch: number,
): Uint8Array {
  const body = concat(
    Uint8Array.of(1, 1),
    id(scope),
    u32(epoch),
    deviceFingerprint(recipient),
    sender.signKey,
    randomBytes(32 + 48),
  );
  return concat(body, sender.sign(concat(enc.encode('workspace-e2e-v1 envelope-sig'), body)));
}
