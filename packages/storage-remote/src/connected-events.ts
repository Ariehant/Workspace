/**
 * The activity log people see in Integrations: what was connected and disconnected, by which
 * account, and when apps' data was read (searches, browsing, previews, content for AI). Nothing is
 * tracked that isn't shown here. Reads in the same minute are kept as one row with a count,
 * and rows go after 180 days.
 */
import type pg from 'pg';

export type ConnectedAction =
  | 'connected'
  | 'disconnected'
  | 'revoked'
  | 'refused'
  | 'needs_auth'
  | 'search'
  | 'browse'
  | 'preview'
  | 'context';

/** Reads, counted per minute; the rest are kept one by one. */
const COUNTED: readonly ConnectedAction[] = ['search', 'browse', 'preview', 'context'];
const KEEP_DAYS = 180;

export interface ConnectedEvent {
  id: string;
  pluginId: string | null;
  app: string;
  userId: string | null;
  account: string | null;
  action: ConnectedAction;
  detail: string | null;
  count: number;
  at: number;
}

interface Row {
  id: string;
  plugin_id: string | null;
  app: string;
  user_id: string | null;
  account: string | null;
  action: ConnectedAction;
  detail: string | null;
  count: number;
  at: Date;
}

const toEvent = (r: Row): ConnectedEvent => ({
  id: String(r.id),
  pluginId: r.plugin_id,
  app: r.app,
  userId: r.user_id,
  account: r.account,
  action: r.action,
  detail: r.detail,
  count: r.count,
  at: r.at.getTime(),
});

export class ConnectedEvents {
  private lastPrune = 0;

  constructor(private readonly pool: pg.Pool) {}

  async record(input: {
    workspaceId: string;
    pluginId: string | null;
    app: string;
    userId: string | null;
    account?: string | null;
    action: ConnectedAction;
    detail?: string | null;
  }): Promise<void> {
    const detail = input.detail?.slice(0, 300) ?? null;
    if (COUNTED.includes(input.action)) {
      const { rowCount } = await this.pool.query(
        `UPDATE connected_events SET count = count + 1, at = now()
         WHERE id = (SELECT id FROM connected_events
           WHERE workspace_id = $1 AND plugin_id IS NOT DISTINCT FROM $2 AND user_id IS NOT DISTINCT FROM $3
             AND action = $4 AND at > now() - interval '1 minute'
           ORDER BY at DESC LIMIT 1)`,
        [input.workspaceId, input.pluginId, input.userId, input.action],
      );
      if (rowCount) return;
    }
    await this.pool.query(
      `INSERT INTO connected_events (workspace_id, plugin_id, app, user_id, account, action, detail)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [
        input.workspaceId,
        input.pluginId,
        input.app.slice(0, 100),
        input.userId,
        input.account?.slice(0, 320) ?? null,
        input.action,
        detail,
      ],
    );
    if (Date.now() - this.lastPrune > 3_600_000) {
      this.lastPrune = Date.now();
      await this.pool.query(
        `DELETE FROM connected_events WHERE at < now() - make_interval(days => $1)`,
        [KEEP_DAYS],
      );
    }
  }

  /** A workspace's log, newest first: everyone's (`userId` null) or one person's. */
  async list(
    workspaceId: string,
    options: { userId?: string | null; limit?: number; before?: number | null } = {},
  ): Promise<ConnectedEvent[]> {
    const { rows } = await this.pool.query<Row>(
      `SELECT * FROM connected_events
       WHERE workspace_id = $1 AND ($2::uuid IS NULL OR user_id = $2)
         AND ($3::timestamptz IS NULL OR at < $3)
       ORDER BY at DESC, id DESC LIMIT $4`,
      [
        workspaceId,
        options.userId ?? null,
        options.before ? new Date(options.before) : null,
        Math.min(Math.max(options.limit ?? 100, 1), 500),
      ],
    );
    return rows.map(toEvent);
  }
}
