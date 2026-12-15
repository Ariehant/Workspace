/**
 * Tokens and passwords, sealed with Electron's `safeStorage` (the system keyring: GNOME Keyring
 * or KWallet on Linux, the Keychain on macOS, DPAPI on Windows). With no secure keyring they're
 * kept in memory for this run only, and the app says so: never saved in plain text (the same
 * rule as the Workspace desktop app's). See `keyring.ts`.
 */
import { safeStorage } from 'electron';
import type { Cache } from './cache';
import { createSecrets, secretPolicy } from './keyring';

/** The end-to-end tests run without a keyring and restart with accounts (`keyring.ts`). */
const testing = () => !!process.env.CALENDAR_E2E && process.env.CALENDAR_E2E_PLAIN_KEYRING === '1';

const secrets = createSecrets(safeStorage, () =>
  secretPolicy(safeStorage, process.platform, testing()),
);

/** Whether tokens are saved, encrypted by the system's keyring (else: for this run). */
export const secureStorage = secrets.secureStorage;
export const seal = secrets.seal;
/** The token, or null if it can't be read (a keyring that changed, a previous run's). */
export const unseal = secrets.unseal;

/** At startup: tokens an older version saved without a secure keyring move off disk. */
export function migrateSecrets(cache: Cache): void {
  secrets.migrate({
    ids: () => cache.accounts().map((account) => account.id),
    get: (id) => cache.sealedToken(id),
    set: (id, sealed) => cache.setSealedToken(id, sealed),
  });
}
