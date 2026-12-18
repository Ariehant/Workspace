/**
 * SSH keys for the server's SSH gateway: each belongs to a person, who connects with it to
 * reach the server from anywhere (the tunnel only; every request in it still signs in).
 */
import { randomUUID } from 'node:crypto';
import type pg from 'pg';

export interface SshKey {
  id: string;
  userId: string;
  /** In OpenSSH's one-line form (`ssh-ed25519 AAAA…`), without a comment. */
  publicKey: string;
  /** `SHA256:` and the key's SHA-256 in unpadded base64, as `ssh-keygen -l` shows it. */
  fingerprint: string;
  label: string;
  createdAt: number;
  lastUsedAt: number | null;
}

interface SshKeyRow {
  id: string;
  user_id: string;
  public_key: string;
  fingerprint: string;
  label: string;
  created_at: Date;
  last_used_at: Date | null;
}

const toKey = (r: SshKeyRow): SshKey => ({
  id: r.id,
  userId: r.user_id,
  publicKey: r.public_key,
  fingerprint: r.fingerprint,
  label: r.label,
  createdAt: r.created_at.getTime(),
  lastUsedAt: r.last_used_at?.getTime() ?? null,
});

/** At most this many keys per person. */
export const MAX_SSH_KEYS = 20;

export class SshKeys {
  constructor(private readonly pool: pg.Pool) {}

  async list(userId: string): Promise<SshKey[]> {
    const { rows } = await this.pool.query<SshKeyRow>(
      'SELECT * FROM ssh_keys WHERE user_id = $1 ORDER BY created_at',
      [userId],
    );
    return rows.map(toKey);
  }

  async byFingerprint(fingerprint: string): Promise<SshKey | null> {
    const { rows } = await this.pool.query<SshKeyRow>(
      'SELECT * FROM ssh_keys WHERE fingerprint = $1',
      [fingerprint],
    );
    return rows[0] ? toKey(rows[0]) : null;
  }

  async byId(id: string): Promise<SshKey | null> {
    const { rows } = await this.pool.query<SshKeyRow>('SELECT * FROM ssh_keys WHERE id = $1', [id]);
    return rows[0] ? toKey(rows[0]) : null;
  }

  /**
   * Add a key (null: it's someone else's already, or this person has the most allowed).
   * Adding one this person already has gives it back, relabelled.
   */
  async add(input: {
    userId: string;
    publicKey: string;
    fingerprint: string;
    label: string;
  }): Promise<SshKey | null> {
    const existing = await this.byFingerprint(input.fingerprint);
    if (existing) {
      if (existing.userId !== input.userId) return null;
      await this.pool.query('UPDATE ssh_keys SET label = $2 WHERE id = $1', [
        existing.id,
        input.label,
      ]);
      return { ...existing, label: input.label };
    }
    const { rows: count } = await this.pool.query<{ n: string }>(
      'SELECT count(*) AS n FROM ssh_keys WHERE user_id = $1',
      [input.userId],
    );
    if (Number(count[0]?.n ?? 0) >= MAX_SSH_KEYS) return null;
    const { rows } = await this.pool.query<SshKeyRow>(
      `INSERT INTO ssh_keys (id, user_id, public_key, fingerprint, label)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (fingerprint) DO NOTHING RETURNING *`,
      [randomUUID(), input.userId, input.publicKey, input.fingerprint, input.label],
    );
    return rows[0] ? toKey(rows[0]) : null;
  }

  async remove(userId: string, id: string): Promise<boolean> {
    const { rowCount } = await this.pool.query(
      'DELETE FROM ssh_keys WHERE id = $1 AND user_id = $2',
      [id, userId],
    );
    return (rowCount ?? 0) > 0;
  }

  async touch(id: string): Promise<void> {
    await this.pool.query('UPDATE ssh_keys SET last_used_at = now() WHERE id = $1', [id]);
  }

  /** Whether a person may use the gateway: an enabled account in at least one workspace. */
  async mayConnect(userId: string): Promise<boolean> {
    const { rows } = await this.pool.query(
      `SELECT 1 FROM users u JOIN workspace_members m ON m.user_id = u.id
       WHERE u.id = $1 AND u.disabled_at IS NULL LIMIT 1`,
      [userId],
    );
    return rows.length > 0;
  }
}
