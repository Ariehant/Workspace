/**
 * End-to-end encrypted teamspaces: people's devices (public keys only), scope keys sealed
 * to each device, a person's recovery backup, and the sealed attachments of encrypted
 * scopes. The server never holds a key that opens anything here.
 */
import { randomUUID } from 'node:crypto';
import type pg from 'pg';

export interface E2eDevice {
  id: string;
  userId: string;
  /** Ed25519 then X25519 (64 bytes). */
  publicKeys: Uint8Array;
  /** The Ed25519 half: what sealed updates and envelopes are signed with. */
  signKey: Uint8Array;
  name: string;
  createdAt: number;
  revokedAt: number | null;
}

interface DeviceRow {
  id: string;
  user_id: string;
  public_keys: Buffer;
  sign_key: Buffer;
  name: string;
  created_at: Date;
  revoked_at: Date | null;
}

const toDevice = (r: DeviceRow): E2eDevice => ({
  id: r.id,
  userId: r.user_id,
  publicKeys: new Uint8Array(r.public_keys),
  signKey: new Uint8Array(r.sign_key),
  name: r.name,
  createdAt: r.created_at.getTime(),
  revokedAt: r.revoked_at?.getTime() ?? null,
});

/** At most this many devices per person (revoked ones included). */
export const MAX_DEVICES = 50;
/** A recovery backup's largest size (the sealed keyring of every scope a person is in). */
export const MAX_KEY_BACKUP_BYTES = 1024 * 1024;

export class DeviceLimitError extends Error {
  constructor() {
    super(`At most ${MAX_DEVICES} devices`);
  }
}

export class E2eStore {
  constructor(private readonly pool: pg.Pool) {}

  // --- Devices ---------------------------------------------------------------------

  /**
   * Register a device (or find it again: the same keys give the same device). Throws
   * `DeviceLimitError` past `MAX_DEVICES`, and if the keys belong to someone else.
   */
  async addDevice(
    userId: string,
    publicKeys: Uint8Array,
    name: string,
  ): Promise<{ device: E2eDevice; created: boolean }> {
    const signKey = publicKeys.subarray(0, 32);
    const { rows: found } = await this.pool.query<DeviceRow>(
      'SELECT * FROM devices WHERE sign_key = $1',
      [Buffer.from(signKey)],
    );
    if (found[0]) {
      if (found[0].user_id !== userId || !Buffer.from(publicKeys).equals(found[0].public_keys)) {
        throw new Error('These keys belong to another device');
      }
      return { device: toDevice(found[0]), created: false };
    }
    const { rows: count } = await this.pool.query<{ n: string }>(
      'SELECT count(*) AS n FROM devices WHERE user_id = $1',
      [userId],
    );
    if (Number(count[0]!.n) >= MAX_DEVICES) throw new DeviceLimitError();
    const { rows } = await this.pool.query<DeviceRow>(
      `INSERT INTO devices (id, user_id, public_keys, sign_key, name) VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (sign_key) DO NOTHING RETURNING *`,
      [randomUUID(), userId, Buffer.from(publicKeys), Buffer.from(signKey), name.slice(0, 100)],
    );
    if (!rows[0]) return this.addDevice(userId, publicKeys, name); // a concurrent insert won
    return { device: toDevice(rows[0]), created: true };
  }

  async device(id: string): Promise<E2eDevice | null> {
    const { rows } = await this.pool.query<DeviceRow>('SELECT * FROM devices WHERE id = $1', [id]);
    return rows[0] ? toDevice(rows[0]) : null;
  }

  async deviceBySignKey(signKey: Uint8Array): Promise<E2eDevice | null> {
    const { rows } = await this.pool.query<DeviceRow>('SELECT * FROM devices WHERE sign_key = $1', [
      Buffer.from(signKey),
    ]);
    return rows[0] ? toDevice(rows[0]) : null;
  }

  async devicesOf(userId: string): Promise<E2eDevice[]> {
    const { rows } = await this.pool.query<DeviceRow>(
      'SELECT * FROM devices WHERE user_id = $1 ORDER BY created_at',
      [userId],
    );
    return rows.map(toDevice);
  }

  /** The live devices of these people. */
  async liveDevicesOf(userIds: readonly string[]): Promise<E2eDevice[]> {
    if (userIds.length === 0) return [];
    const { rows } = await this.pool.query<DeviceRow>(
      'SELECT * FROM devices WHERE user_id = ANY($1::uuid[]) AND revoked_at IS NULL ORDER BY created_at',
      [userIds],
    );
    return rows.map(toDevice);
  }

  /**
   * Revoke one of a person's devices: its envelopes go (it gets no more keys), and every
   * encrypted scope it held a key for needs a new epoch (it may have kept the old keys).
   * Returns those scopes, or null if there was no such live device.
   */
  async revokeDevice(
    userId: string,
    deviceId: string,
  ): Promise<{ workspaceId: string; scopeId: string }[] | null> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const { rowCount } = await client.query(
        'UPDATE devices SET revoked_at = now() WHERE id = $1 AND user_id = $2 AND revoked_at IS NULL',
        [deviceId, userId],
      );
      if (!rowCount) {
        await client.query('ROLLBACK');
        return null;
      }
      const { rows } = await client.query<{ workspace_id: string; scope_id: string }>(
        `UPDATE scopes s SET needs_rotation = true
         FROM (SELECT DISTINCT scope_id FROM key_envelopes WHERE device_id = $1) k
         WHERE s.id = k.scope_id AND s.encrypted
         RETURNING s.workspace_id, s.id AS scope_id`,
        [deviceId],
      );
      await client.query('DELETE FROM key_envelopes WHERE device_id = $1', [deviceId]);
      await client.query('COMMIT');
      return rows.map((r) => ({ workspaceId: r.workspace_id, scopeId: r.scope_id }));
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      throw error;
    } finally {
      client.release();
    }
  }

  // --- Scope keys ------------------------------------------------------------------

  /** The envelopes sealed to a device for a scope (one per epoch it was given). */
  async envelopesFor(
    scopeId: string,
    deviceId: string,
  ): Promise<{ epoch: number; envelope: Uint8Array }[]> {
    const { rows } = await this.pool.query<{ epoch: number; envelope: Buffer }>(
      'SELECT epoch, envelope FROM key_envelopes WHERE scope_id = $1 AND device_id = $2 ORDER BY epoch',
      [scopeId, deviceId],
    );
    return rows.map((r) => ({ epoch: r.epoch, envelope: new Uint8Array(r.envelope) }));
  }

  /** Which of these devices hold the scope's key for `epoch`. */
  async holders(scopeId: string, epoch: number): Promise<Set<string>> {
    const { rows } = await this.pool.query<{ device_id: string }>(
      'SELECT device_id FROM key_envelopes WHERE scope_id = $1 AND epoch = $2',
      [scopeId, epoch],
    );
    return new Set(rows.map((r) => r.device_id));
  }

  /**
   * Store envelopes for one of the scope's epochs, up to the current one (an envelope already there is kept:
   * each device's key is handed over once). Returns how many were new. The caller checked
   * each one's signature, sender and recipient.
   */
  async putEnvelopes(
    scopeId: string,
    epoch: number,
    envelopes: readonly { deviceId: string; envelope: Uint8Array }[],
  ): Promise<number> {
    if (envelopes.length === 0) return 0;
    const { rowCount } = await this.pool.query(
      `INSERT INTO key_envelopes (scope_id, epoch, device_id, envelope)
       SELECT $1, $2, * FROM unnest($3::uuid[], $4::bytea[])
       WHERE EXISTS (SELECT 1 FROM scopes WHERE id = $1 AND encrypted AND epoch >= $2)
       ON CONFLICT DO NOTHING`,
      [
        scopeId,
        epoch,
        envelopes.map((e) => e.deviceId),
        envelopes.map((e) => Buffer.from(e.envelope)),
      ],
    );
    return rowCount ?? 0;
  }

  /**
   * Start the next epoch: the scope's epoch goes up by one (from `from`, so two devices
   * rotating at once can't both win) with the new key's envelopes, and pushes sealed under
   * the old epoch are refused from now on. Returns false if someone rotated first.
   */
  async rotate(
    scopeId: string,
    from: number,
    envelopes: readonly { deviceId: string; envelope: Uint8Array }[],
  ): Promise<boolean> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const { rowCount } = await client.query(
        `UPDATE scopes SET epoch = epoch + 1, needs_rotation = false
         WHERE id = $1 AND encrypted AND epoch = $2`,
        [scopeId, from],
      );
      if (!rowCount) {
        await client.query('ROLLBACK');
        return false;
      }
      if (envelopes.length > 0) {
        await client.query(
          `INSERT INTO key_envelopes (scope_id, epoch, device_id, envelope)
           SELECT $1, $2, * FROM unnest($3::uuid[], $4::bytea[])`,
          [
            scopeId,
            from + 1,
            envelopes.map((e) => e.deviceId),
            envelopes.map((e) => Buffer.from(e.envelope)),
          ],
        );
      }
      await client.query('COMMIT');
      return true;
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      throw error;
    } finally {
      client.release();
    }
  }

  /** Who holds the current key of each encrypted scope of a workspace (by person). */
  async holdersIn(workspaceId: string): Promise<{ scopeId: string; userId: string }[]> {
    const { rows } = await this.pool.query<{ scope_id: string; user_id: string }>(
      `SELECT DISTINCT k.scope_id, d.user_id FROM key_envelopes k
       JOIN scopes s ON s.id = k.scope_id AND s.epoch = k.epoch AND s.encrypted
       JOIN devices d ON d.id = k.device_id
       WHERE s.workspace_id = $1`,
      [workspaceId],
    );
    return rows.map((r) => ({ scopeId: r.scope_id, userId: r.user_id }));
  }

  /** Someone lost access to a scope: their devices' envelopes for it go (every epoch). */
  async dropEnvelopesOf(scopeId: string, userId: string): Promise<void> {
    await this.pool.query(
      `DELETE FROM key_envelopes WHERE scope_id = $1
       AND device_id IN (SELECT id FROM devices WHERE user_id = $2)`,
      [scopeId, userId],
    );
  }

  /** Someone lost access to these scopes: the next member's device online rotates. */
  async markRotation(scopeIds: readonly string[]): Promise<string[]> {
    if (scopeIds.length === 0) return [];
    const { rows } = await this.pool.query<{ id: string }>(
      `UPDATE scopes SET needs_rotation = true WHERE id = ANY($1::uuid[]) AND encrypted
       RETURNING id`,
      [scopeIds],
    );
    return rows.map((r) => r.id);
  }

  // --- Recovery backup -------------------------------------------------------------

  async backup(userId: string): Promise<Uint8Array | null> {
    const { rows } = await this.pool.query<{ blob: Buffer }>(
      'SELECT blob FROM key_backups WHERE user_id = $1',
      [userId],
    );
    return rows[0] ? new Uint8Array(rows[0].blob) : null;
  }

  async setBackup(userId: string, blob: Uint8Array | null): Promise<void> {
    if (!blob) {
      await this.pool.query('DELETE FROM key_backups WHERE user_id = $1', [userId]);
      return;
    }
    await this.pool.query(
      `INSERT INTO key_backups (user_id, blob) VALUES ($1, $2)
       ON CONFLICT (user_id) DO UPDATE SET blob = EXCLUDED.blob, updated_at = now()`,
      [userId, Buffer.from(blob)],
    );
  }

  // --- Sealed attachments ----------------------------------------------------------

  /** Record a sealed attachment's scope (the first upload decides it). Returns its scope. */
  async addScopeFile(
    workspaceId: string,
    fileId: string,
    scopeId: string,
    userId: string,
  ): Promise<string> {
    const { rows } = await this.pool.query<{ scope_id: string }>(
      `WITH ins AS (
         INSERT INTO scope_files (workspace_id, file_id, scope_id, uploaded_by) VALUES ($1, $2, $3, $4)
         ON CONFLICT DO NOTHING RETURNING scope_id
       )
       SELECT scope_id FROM ins
       UNION ALL
       SELECT scope_id FROM scope_files WHERE workspace_id = $1 AND file_id = $2
       LIMIT 1`,
      [workspaceId, fileId, scopeId, userId],
    );
    return rows[0]?.scope_id ?? scopeId;
  }

  async scopeOfFile(workspaceId: string, fileId: string): Promise<string | null> {
    const { rows } = await this.pool.query<{ scope_id: string }>(
      'SELECT scope_id FROM scope_files WHERE workspace_id = $1 AND file_id = $2',
      [workspaceId, fileId],
    );
    return rows[0]?.scope_id ?? null;
  }
}
