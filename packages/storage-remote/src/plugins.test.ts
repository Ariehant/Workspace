import pg from 'pg';
import { afterAll, describe, expect, inject, it } from 'vitest';
import { MIGRATIONS, migrate } from './migrations';
import { PgStore } from './store';
import { createTestDatabase } from './testing';

const pools: pg.Pool[] = [];
afterAll(async () => {
  for (const pool of pools) await pool.end();
});

describe('Plugins', () => {
  it('moves a plugin’s sign-in to its maker’s connection (migration 24)', async () => {
    const url = await createTestDatabase(inject('pgUrl'));
    const pool = new pg.Pool({ connectionString: url, max: 2 });
    pools.push(pool);
    // The schema as it was before connections.
    await pool.query(
      'CREATE TABLE schema_migrations (version int PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())',
    );
    for (let v = 0; v < 23; v++) {
      await pool.query(MIGRATIONS[v]!);
      await pool.query('INSERT INTO schema_migrations (version) VALUES ($1)', [v + 1]);
    }
    const ada = '00000000-0000-4000-8000-00000000000a';
    const ws = '00000000-0000-4000-8000-0000000000aa';
    await pool.query("INSERT INTO users (id, email, name) VALUES ($1, 'ada@lab.io', 'Ada')", [ada]);
    await pool.query("INSERT INTO workspaces (id, name) VALUES ($1, 'Lab')", [ws]);
    await pool.query(
      `INSERT INTO plugins (id, workspace_id, name, url, auth, header_name, secret, status, created_by)
       VALUES ('00000000-0000-4000-8000-0000000000b1', $1, 'GitHub', 'https://x/mcp', 'header',
               'Authorization', 'sealed', 'connected', $2),
              ('00000000-0000-4000-8000-0000000000b2', $1, 'Open', 'https://y/mcp', 'none',
               NULL, NULL, 'connected', $2)`,
      [ws, ada],
    );
    await migrate(pool);

    const store = new PgStore(url, { max: 2 });
    try {
      const kept = await store.plugins.connection('00000000-0000-4000-8000-0000000000b1', ada);
      expect(kept).toMatchObject({ secret: 'sealed', connection: { status: 'connected' } });
      expect(await store.plugins.connection('00000000-0000-4000-8000-0000000000b2', ada)).toBe(
        null,
      );
      const plugins = await store.plugins.list(ws);
      expect(plugins.map((p) => [p.name, p.catalogKey, p.hasOauthClient])).toEqual([
        ['GitHub', null, false],
        ['Open', null, false],
      ]);
    } finally {
      await store.close();
    }
  });

  it('keeps each person’s connection, and a sign-in’s state once', async () => {
    const store = new PgStore(await createTestDatabase(inject('pgUrl')), { max: 2 });
    await store.migrate();
    try {
      const make = (name: string) =>
        store.accounts.createUser({ email: `${name}@lab.io`, name, passwordHash: null });
      const ada = (await make('ada'))!;
      const bob = (await make('bob'))!;
      const ws = await store.createWorkspace('Lab', ada.id);
      const plugin = await store.plugins.create({
        workspaceId: ws.id,
        catalogKey: 'linear',
        name: 'Linear',
        url: 'https://mcp.linear.app/mcp',
        auth: 'oauth',
        createdBy: ada.id,
      });
      expect(plugin).toMatchObject({ catalogKey: 'linear', usableBy: 'admins' });

      await store.plugins.saveConnection(plugin.id, ada.id, 'ada-secret');
      await store.plugins.setConnectionStatus(plugin.id, ada.id, 'connected', null);
      expect(await store.plugins.connectionsFor(ws.id, ada.id)).toMatchObject([
        { pluginId: plugin.id, status: 'connected' },
      ]);
      expect(await store.plugins.connectionsFor(ws.id, bob.id)).toEqual([]);

      // Bob starts signing in: a connection with no secret yet, its state once.
      await store.plugins.startSignIn(plugin.id, bob.id, 'state-1');
      expect((await store.plugins.connection(plugin.id, bob.id))!.secret).toBe(null);
      const finished = await store.plugins.finishSignIn('state-1');
      expect(finished).toMatchObject({ plugin: { id: plugin.id }, userId: bob.id });
      expect(await store.plugins.finishSignIn('state-1')).toBe(null);
      // Starting again keeps what's saved.
      await store.plugins.startSignIn(plugin.id, ada.id, 'state-2');
      expect((await store.plugins.connection(plugin.id, ada.id))!.secret).toBe('ada-secret');

      await store.plugins.setOauthClient(ws.id, plugin.id, 'sealed-client');
      expect(await store.plugins.oauthClient(ws.id, plugin.id)).toBe('sealed-client');
      expect((await store.plugins.get(ws.id, plugin.id))!.hasOauthClient).toBe(true);

      expect(await store.plugins.deleteConnection(plugin.id, ada.id)).toBe(true);
      expect(await store.plugins.connection(plugin.id, ada.id)).toBe(null);
      // Removing the plugin removes its connections.
      await store.plugins.delete(ws.id, plugin.id);
      expect(await store.plugins.connection(plugin.id, bob.id)).toBe(null);
    } finally {
      await store.close();
    }
  });
});
