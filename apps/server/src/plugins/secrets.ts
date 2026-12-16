/**
 * Plugin credentials at rest. With `SECRETS_KEY` set they're sealed with AES-256-GCM (the
 * key is the SHA-256 of the setting); without it they're kept as given, as webhook secrets
 * are, and sealed from the first save after a key is set.
 */
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';

const SEALED = 'v1:';
const PLAIN = 'plain:';

export class SecretsError extends Error {}

const keyOf = (secret: string) => createHash('sha256').update(secret).digest();

export function seal(value: unknown, secretsKey: string | null): string {
  const text = JSON.stringify(value);
  if (!secretsKey) return PLAIN + text;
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
