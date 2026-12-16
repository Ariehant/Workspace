/**
 * Workspace's own PIN for the lock: 4 to 12 digits, kept as a salted scrypt hash (never the
 * PIN). It's how the lock opens where the computer's own sign-in can't be used, and the way
 * back in when that sign-in isn't available. After 5 wrong tries, each further try waits:
 * 30 seconds, then twice as long each time (up to an hour); the count survives a restart.
 */
import { randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';

export interface PinHash {
  salt: string;
  hash: string;
}

export interface PinTries {
  failures: number;
  /** When the next try is allowed (ms since the epoch), or 0. */
  until: number;
}

const FREE_TRIES = 5;
const FIRST_WAIT_MS = 30_000;
const MAX_WAIT_MS = 3_600_000;
const KEY_LENGTH = 32;
// About 50 ms here: slow for guessing, unnoticeable for a person.
const SCRYPT = { N: 2 ** 15, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };

export const isPin = (pin: unknown): pin is string =>
  typeof pin === 'string' && /^\d{4,12}$/.test(pin);

export function hashPin(pin: string, salt = randomBytes(16)): PinHash {
  const hash = scryptSync(pin, salt, KEY_LENGTH, SCRYPT);
  return { salt: salt.toString('base64'), hash: hash.toString('base64') };
}

export function pinMatches(pin: string, stored: PinHash): boolean {
  const expected = Buffer.from(stored.hash, 'base64');
  const actual = scryptSync(pin, Buffer.from(stored.salt, 'base64'), expected.length, SCRYPT);
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}

/** How long to wait after this many wrong tries in a row. */
export function waitAfter(failures: number): number {
  if (failures < FREE_TRIES) return 0;
  return Math.min(FIRST_WAIT_MS * 2 ** (failures - FREE_TRIES), MAX_WAIT_MS);
}

export type PinCheck =
  | { ok: true; tries: PinTries }
  | { ok: false; reason: 'wrong' | 'wait'; retryAt: number; tries: PinTries };

/** Check a PIN against the stored hash, counting wrong tries. */
export function checkPin(
  pin: string,
  stored: PinHash,
  tries: PinTries,
  now = Date.now(),
): PinCheck {
  if (tries.until > now) return { ok: false, reason: 'wait', retryAt: tries.until, tries };
  if (isPin(pin) && pinMatches(pin, stored)) return { ok: true, tries: { failures: 0, until: 0 } };
  const failures = tries.failures + 1;
  const wait = waitAfter(failures);
  const next = { failures, until: wait ? now + wait : 0 };
  return { ok: false, reason: 'wrong', retryAt: next.until, tries: next };
}
