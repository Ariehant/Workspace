/**
 * Secrets this app keeps (the sync session token, Google's refresh token): saved encrypted by
 * the system keyring (Electron's `safeStorage`) where there is one. Without one they're kept in
 * memory for this run only (the person signs in again after a restart): never written as plain
 * text, nor with Linux's `basic_text` "encryption", whose key is the same on every computer.
 *
 * A secret an older version saved that way is used for this run, then removed from disk (or,
 * if a keyring is there now, saved again with it).
 */

/** What's used of Electron's `safeStorage` (tests pass a fake). */
export interface Keyring {
  isEncryptionAvailable(): boolean;
  getSelectedStorageBackend(): string;
  encryptString(plainText: string): Buffer;
  decryptString(encrypted: Buffer): string;
  /** Linux: allow the fixed-key `basic_text` encryption (only ever for the tests, below). */
  setUsePlainTextEncryption?(usePlainText: boolean): void;
}

/** A secret as saved (`plain`: by versions before this rule, read only to move it off disk). */
export type StoredSecret = { enc: 'os' | 'plain'; value: string };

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
 * and `unknown` (asked before `ready`) aren't. The end-to-end tests run without a keyring and
 * restart the app signed in, so they may turn `basic_text` on and accept it
 * (`WORKSPACE_E2E=1` with `WORKSPACE_E2E_PLAIN_KEYRING=1`).
 */
export function secretPolicy(
  keyring: Keyring,
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): SecretPolicy {
  const testing =
    platform === 'linux' && !!env.WORKSPACE_E2E && env.WORKSPACE_E2E_PLAIN_KEYRING === '1';
  if (testing && !keyring.isEncryptionAvailable()) keyring.setUsePlainTextEncryption?.(true);
  const available = keyring.isEncryptionAvailable();
  if (platform !== 'linux') return { persist: available, fixedKey: () => false, weak: () => false };
  const backend = keyring.getSelectedStorageBackend();
  const persist = available && (backend === 'basic_text' ? testing : backend !== 'unknown');
  const fixedKey = (encrypted: Buffer) => encrypted.subarray(0, 3).toString('latin1') === 'v10';
  return {
    persist,
    fixedKey,
    weak: (encrypted) => backend !== 'basic_text' && fixedKey(encrypted),
  };
}

/** The secret as it should be saved, or null: keep it in memory only. */
export function sealSecret(
  keyring: Keyring,
  policy: SecretPolicy,
  secret: string,
): StoredSecret | null {
  return policy.persist
    ? { enc: 'os', value: keyring.encryptString(secret).toString('base64') }
    : null;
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
 * A saved secret, read: the secret (null if it can't be, e.g. the keyring changed), and what to
 * do with what's on disk: keep it, save it again (now with the keyring), or delete it.
 */
export function readSecret(
  keyring: Keyring,
  policy: SecretPolicy,
  stored: StoredSecret | null | undefined,
): { secret: string | null; action: 'keep' | 'reseal' | 'delete' } {
  if (!stored || typeof stored.value !== 'string') return { secret: null, action: 'keep' };
  let secret: string;
  let weak = true;
  if (stored.enc === 'os') {
    const bytes = Buffer.from(stored.value, 'base64');
    const read = decrypt(keyring, policy, bytes);
    // Not readable now (another keyring, or none this run): leave it, it may be again.
    if (read === null) return { secret: null, action: 'keep' };
    secret = read;
    weak = !policy.persist || policy.weak(bytes);
  } else {
    secret = stored.value;
  }
  if (!weak) return { secret, action: 'keep' };
  return { secret, action: policy.persist ? 'reseal' : 'delete' };
}

/**
 * One secret in a setting: saved with the keyring, or held here for this run when there's
 * none. Reading a weakly saved one moves it (see above).
 */
export class SecretSlot {
  private memory: string | null = null;

  constructor(
    private readonly options: {
      keyring: Keyring;
      policy: () => SecretPolicy;
      load: () => StoredSecret | null | undefined;
      save: (stored: StoredSecret | null) => void;
    },
  ) {}

  get(): string | null {
    if (this.memory !== null) return this.memory;
    const { keyring, policy, load, save } = this.options;
    const now = policy();
    const { secret, action } = readSecret(keyring, now, load());
    if (secret === null) return null;
    if (action === 'reseal') save(sealSecret(keyring, now, secret));
    if (action === 'delete') {
      save(null);
      this.memory = secret;
    }
    return secret;
  }

  /** Keep a new secret (null: forget it, here and on disk). */
  set(secret: string | null): void {
    const { keyring, policy, save } = this.options;
    const sealed = secret === null ? null : sealSecret(keyring, policy(), secret);
    this.memory = secret !== null && !sealed ? secret : null;
    save(sealed);
  }

  /** It's held for this run only. */
  get sessionOnly(): boolean {
    return this.memory !== null;
  }
}
