/**
 * Row and field rules of databases (who sees which rows and properties; see
 * `@workspace/database`'s rules.ts). Kept here, never in the database doc, so they can't be
 * read or changed by syncing it.
 */
import type pg from 'pg';

export interface StoredRules {
  rows: string[];
  hidden: string[];
  exempt: string[];
}

export class DatabaseRulesStore {
  constructor(private readonly pool: pg.Pool) {}

  /** Every database with rules in a workspace. */
  async all(workspaceId: string): Promise<Map<string, StoredRules>> {
    const { rows } = await this.pool.query<{ database_id: string; rules: StoredRules }>(
      'SELECT database_id, rules FROM database_rules WHERE workspace_id = $1',
      [workspaceId],
    );
    return new Map(rows.map((r) => [r.database_id, r.rules]));
  }

  async get(workspaceId: string, databaseId: string): Promise<StoredRules | null> {
    const { rows } = await this.pool.query<{ rules: StoredRules }>(
      'SELECT rules FROM database_rules WHERE workspace_id = $1 AND database_id = $2',
      [workspaceId, databaseId],
    );
    return rows[0]?.rules ?? null;
  }

  async set(
    workspaceId: string,
    databaseId: string,
    rules: StoredRules,
    updatedBy: string | null,
  ): Promise<void> {
    await this.pool.query(
      `INSERT INTO database_rules (workspace_id, database_id, rules, updated_by)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (workspace_id, database_id)
       DO UPDATE SET rules = $3, updated_by = $4, updated_at = now()`,
      [workspaceId, databaseId, JSON.stringify(rules), updatedBy],
    );
  }

  async remove(workspaceId: string, databaseId: string): Promise<void> {
    await this.pool.query(
      'DELETE FROM database_rules WHERE workspace_id = $1 AND database_id = $2',
      [workspaceId, databaseId],
    );
  }

  /**
   * Which ruled databases a device was last sent as a projection (true) or whole (false),
   * so it's sent the other form when that changes.
   */
  async deviceForms(workspaceId: string, deviceId: string): Promise<Map<string, boolean>> {
    const { rows } = await this.pool.query<{ database_id: string; projected: boolean }>(
      'SELECT database_id, projected FROM database_rules_devices WHERE workspace_id = $1 AND device_id = $2',
      [workspaceId, deviceId],
    );
    return new Map(rows.map((r) => [r.database_id, r.projected]));
  }

  async setDeviceForm(
    workspaceId: string,
    deviceId: string,
    databaseId: string,
    projected: boolean,
  ): Promise<void> {
    await this.pool.query(
      `INSERT INTO database_rules_devices (workspace_id, device_id, database_id, projected)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (workspace_id, device_id, database_id) DO UPDATE SET projected = $4`,
      [workspaceId, deviceId.slice(0, 200), databaseId, projected],
    );
  }
}
