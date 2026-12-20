/**
 * Connected apps' credentials at rest (tokens, sign-ins, OAuth clients): always sealed with
 * AES-256-GCM, the key being the SHA-256 of `SECRETS_KEY`. Without that setting the server
 * makes a random key once and keeps it next to its files (`.secrets-key`, readable by the
 * server alone), so nothing is ever kept in plain text. Values kept as given by older
 * versions (`plain:`) are still read, and sealed when the server starts.
 */
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Config } from '../config';

const SEALED = 'v1:';
const PLAIN = 'plain:';

export class SecretsError extends Error {}

const keyOf = (secret: string) => createHash('sha256').update(secret).digest();

/** Is this a secret older versions kept as given? */
export const isPlain = (stored: string) => stored.startsWith(PLAIN);

/**
 * The key secrets are sealed with: `SECRETS_KEY`, else one made once and kept in the files
 * folder (mode 0600). With S3 storage there's no such folder, so `SECRETS_KEY` is required.
 */
export function ensureSecretsKey(config: Config): string {
  if (config.plugins.secretsKey) return config.plugins.secretsKey;
  if (config.files.driver !== 'fs') {
    throw new SecretsError(
      'SECRETS_KEY is required with S3 storage (try: openssl rand -base64 32)',
    );
  }
  const file = join(config.files.dir, '.secrets-key');
  // The files folder may not be made yet (the file storage makes it when it's first used).
  mkdirSync(config.files.dir, { recursive: true, mode: 0o700 });
  if (!existsSync(file)) {
    // `wx`: never replace a key another server process just made.
    try {
      writeFileSync(file, randomBytes(48).toString('base64url') + '\n', {
        mode: 0o600,
        flag: 'wx',
      });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
  }
  chmodSync(file, 0o600);
  const key = readFileSync(file, 'utf8').trim();
  if (key.length < 32) throw new SecretsError(`${file} is too short to be a key`);
  config.plugins.secretsKey = key;
  return key;
}

export function seal(value: unknown, secretsKey: string | null): string {
  const text = JSON.stringify(value);
  if (!secretsKey) throw new SecretsError('No key to seal secrets with');
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', keyOf(secretsKey), iv);
  const data = Buffer.concat([cipher.update(text, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return SEALED + [iv, tag, data].map((b) => b.toString('base64url')).join('.');
}

export function unseal<T>(stored: string | null, secretsKey: string | null): T | null {
  if (!stored) return null;
  if (stored.startsWith(PLAIN)) return JSON.parse(stored.slice(PLAIN.length)) as T;
  if (!stored.startsWith(SEALED)) throw new SecretsError('Unknown secret format');
  if (!secretsKey) throw new SecretsError('SECRETS_KEY is needed to read this plugin’s sign-in');
  const [iv, tag, data] = stored
    .slice(SEALED.length)
    .split('.')
    .map((part) => Buffer.from(part, 'base64url'));
  if (!iv || !tag || !data) throw new SecretsError('Unknown secret format');
  try {
    const decipher = createDecipheriv('aes-256-gcm', keyOf(secretsKey), iv);
    decipher.setAuthTag(tag);
    const text = Buffer.concat([decipher.update(data), decipher.final()]).toString('utf8');
    return JSON.parse(text) as T;
  } catch {
    throw new SecretsError('This plugin’s sign-in was sealed with another SECRETS_KEY');
  }
}

/** Seal what older versions kept as given (`plain:`); how many were sealed. */
export async function resealPlainSecrets(
  store: {
    plugins: {
      plainSecrets(): Promise<
        { kind: 'connection' | 'client'; pluginId: string; userId: string | null; secret: string }[]
      >;
      resealed(
        kind: 'connection' | 'client',
        pluginId: string,
        userId: string | null,
        plain: string,
        sealed: string,
      ): Promise<void>;
    };
    mailAccounts: {
      plainSecrets(): Promise<{ id: string; secret: string }[]>;
      resealed(id: string, plain: string, sealed: string): Promise<void>;
    };
  },
  secretsKey: string,
): Promise<number> {
  let count = 0;
  for (const row of await store.plugins.plainSecrets()) {
    const value: unknown = JSON.parse(row.secret.slice(PLAIN.length));
    await store.plugins.resealed(
      row.kind,
      row.pluginId,
      row.userId,
      row.secret,
      seal(value, secretsKey),
    );
    count++;
  }
  for (const row of await store.mailAccounts.plainSecrets()) {
    const value: unknown = JSON.parse(row.secret.slice(PLAIN.length));
    await store.mailAccounts.resealed(row.id, row.secret, seal(value, secretsKey));
    count++;
  }
  return count;
}
