/**
 * How tokens and passwords are kept (Electron-free, so it can be tested; `secrets.ts` gives it
 * Electron's `safeStorage`): sealed by the system keyring where there is a secure one. Without
 * one they're kept in memory for this run only (the account asks to sign in again after a
 * restart): never written as plain text, nor with Linux's `basic_text` "encryption", whose key
 * is the same on every computer.
 *
 * What's saved in an account's `token` column: `{enc:'os', value}` (sealed by the keyring), or
 * `{enc:'session', id}` (the secret is in memory, under `id`, this run only). `{enc:'plain'}`
 * was written by older versions without a keyring; `migrateSecrets` moves it (and `basic_text`
 * ones) off disk at startup: sealed again if there's a keyring now, else kept for this run.
 */
import { randomUUID } from 'node:crypto';

/** What's used of Electron's `safeStorage` (tests pass a fake). */
export interface Keyring {
  isEncryptionAvailable(): boolean;
  getSelectedStorageBackend(): string;
  encryptString(plainText: string): Buffer;
  decryptString(encrypted: Buffer): string;
  /** Linux: allow the fixed-key `basic_text` encryption (only ever for the tests, below). */
  setUsePlainTextEncryption?(usePlainText: boolean): void;
}

type Stored = { enc: 'os' | 'plain'; value: string };
type Sealed = Stored | { enc: 'session'; id: string };

export interface SecretPolicy {
  /** A secure keyring is there: secrets may be saved, encrypted by it. */
  persist: boolean;
  /** Bytes sealed with the fixed key (Linux `v10`: older versions without a keyring). */
  fixedKey: (encrypted: Buffer) => boolean;
  /** Bytes sealed without the keyring's key, though there's one now. */
  weak: (encrypted: Buffer) => boolean;
}

/**
 * Whether this system has a keyring worth trusting. On Linux, `basic_text` (no keyring found)
 * and `unknown` (asked before `ready`) aren't. `testing`: the end-to-end tests, which run
 * without a keyring and restart the app with accounts, turn `basic_text` on and accept it.
 */
export function secretPolicy(
  keyring: Keyring,
  platform: NodeJS.Platform = process.platform,
  testing = false,
): SecretPolicy {
  const allowBasic = testing && platform === 'linux';
  if (allowBasic && !keyring.isEncryptionAvailable()) keyring.setUsePlainTextEncryption?.(true);
  const available = keyring.isEncryptionAvailable();
  if (platform !== 'linux') return { persist: available, fixedKey: () => false, weak: () => false };
  const backend = keyring.getSelectedStorageBackend();
  const persist = available && (backend === 'basic_text' ? allowBasic : backend !== 'unknown');
  const fixedKey = (encrypted: Buffer) => encrypted.subarray(0, 3).toString('latin1') === 'v10';
  return {
    persist,
    fixedKey,
    weak: (encrypted) => backend !== 'basic_text' && fixedKey(encrypted),
  };
}

/**
 * Decrypted, or null. A fixed-key (`v10`) secret is readable without a keyring only with
 * Electron's plain-text encryption on: it's turned on to read it, so it can move off disk (it's
 * never used to save: `persist` stays false for `basic_text`).
 */
function decrypt(keyring: Keyring, policy: SecretPolicy, bytes: Buffer): string | null {
  try {
    return keyring.decryptString(bytes);
  } catch {
    if (!policy.fixedKey(bytes) || !keyring.setUsePlainTextEncryption) return null;
    keyring.setUsePlainTextEncryption(true);
    try {
      return keyring.decryptString(bytes);
    } catch {
      return null;
    }
  }
}

/**
 * A saved secret, read: the secret (null if it can't be, e.g. the keyring changed), and whether
 * what's on disk should move (it's plain, or sealed with the fixed key).
 */
export function readStored(
  keyring: Keyring,
  policy: SecretPolicy,
  stored: Stored,
): { secret: string | null; move: boolean } {
  if (stored.enc === 'plain') return { secret: stored.value, move: true };
  const bytes = Buffer.from(stored.value, 'base64');
  const secret = decrypt(keyring, policy, bytes);
  // Not readable now (another keyring, or none this run): leave it, it may be again.
  if (secret === null) return { secret: null, move: false };
  return { secret, move: !policy.persist || policy.weak(bytes) };
}

const parse = (stored: string): Sealed | null => {
  try {
    const sealed = JSON.parse(stored) as Sealed;
    return sealed && typeof sealed === 'object' && typeof sealed.enc === 'string' ? sealed : null;
  } catch {
    return null;
  }
};

export interface Secrets {
  /** What to save for a secret: sealed by the keyring, or a reference to it in memory. */
  seal(secret: string): string;
  /** The secret, or null if it can't be read (another keyring; a previous run's session). */
  unseal(stored: string): string | null;
  /** Secrets are saved (a secure keyring is there); else they last this run. */
  secureStorage(): boolean;
  /** Move weakly saved secrets off disk (see above). */
  migrate(accounts: {
    ids(): string[];
    get(id: string): string | null;
    set(id: string, sealed: string): void;
  }): number;
}

export function createSecrets(
  keyring: Keyring,
  policy: () => SecretPolicy,
  newId: () => string = randomUUID,
): Secrets {
  const memory = new Map<string, string>();
  const seal = (secret: string) => {
    const now = policy();
    if (now.persist) {
      const sealed: Sealed = { enc: 'os', value: keyring.encryptString(secret).toString('base64') };
      return JSON.stringify(sealed);
    }
    const id = newId();
    memory.set(id, secret);
    return JSON.stringify({ enc: 'session', id } satisfies Sealed);
  };
  return {
    seal,
    unseal: (stored) => {
      const sealed = parse(stored);
      if (!sealed) return null;
      if (sealed.enc === 'session') return memory.get(sealed.id) ?? null;
      return readStored(keyring, policy(), sealed).secret;
    },
    secureStorage: () => policy().persist,
    migrate: (accounts) => {
      let moved = 0;
      for (const id of accounts.ids()) {
        const stored = accounts.get(id);
        const sealed = stored ? parse(stored) : null;
        if (!sealed || sealed.enc === 'session') continue;
        const { secret, move } = readStored(keyring, policy(), sealed);
        if (secret === null || !move) continue;
        accounts.set(id, seal(secret));
        moved++;
      }
      return moved;
    },
  };
}
