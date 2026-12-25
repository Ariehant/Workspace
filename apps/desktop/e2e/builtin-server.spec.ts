/**
 * The built-in server (how Windows and macOS set one up; WORKSPACE_SERVER_ENGINE=builtin here):
 * Settings → Sync → "Set up a server on this computer" downloads PostgreSQL, makes its database,
 * runs the server's own build (apps/server) in a utility process of the app, and asks for the
 * admin account. Then the server card's Stop and Start, and quitting stops it all. For real:
 * PostgreSQL from npm, so it needs the internet, and an ordinary user (it won't run as root).
 */
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { connect } from 'node:net';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, quit, test } from './helpers';
import { POSTGRES_VERSION } from '../src/main/postgres-builds';

const serverDir = fileURLToPath(new URL('../../server', import.meta.url));

/** Whether something listens on 127.0.0.1:port. */
const listening = (port: number) =>
  new Promise<boolean>((resolve) => {
    const socket = connect(port, '127.0.0.1');
    socket.once('connect', () => {
      socket.destroy();
      resolve(true);
    });
    socket.once('error', () => resolve(false));
  });

test.skip(process.getuid?.() === 0, 'PostgreSQL won’t run as root');

test('sets up the built-in server, makes the admin account, and stops it all on quit', async ({
  dataDir,
  launch,
}) => {
  test.setTimeout(420_000);
  const build = spawnSync('node', ['build.mjs'], { cwd: serverDir, encoding: 'utf8' });
  expect(build.status, build.stderr).toBe(0);
  // PostgreSQL's programs unpacked before (WORKSPACE_PG_CACHE), where there's no direct way
  // out to npm; downloaded otherwise.
  const cache = process.env.WORKSPACE_PG_CACHE;
  if (cache) {
    const pg = join(dataDir, 'server', 'pg', POSTGRES_VERSION);
    mkdirSync(pg, { recursive: true });
    cpSync(cache, pg, { recursive: true, verbatimSymlinks: true });
    writeFileSync(join(pg, '.complete'), POSTGRES_VERSION);
  }
  process.env.WORKSPACE_SERVER_ENGINE = 'builtin';
  try {
    const { app, window } = await launch();
    await window.getByTestId('sync-indicator').click();
    const dialog = window.getByTestId('sync-dialog');
    const local = dialog.getByTestId('local-server');
    await expect(local).toHaveAttribute('data-engine', 'builtin');
    await expect(local).toContainText('nothing else to install');
    await local.getByTestId('local-server-setup').click();
    await expect(local.getByTestId('local-server-steps')).toContainText(
      'Download the database (once)',
    );

    // Ready (a download, a new database and the first migration): the admin account is next.
    await expect(dialog).toContainText('a new server: this account becomes its admin', {
      timeout: 360_000,
    });
    const dir = join(dataDir, 'server');
    const env = readFileSync(join(dir, '.env'), 'utf8');
    expect(env).toContain('ENGINE=builtin\n');
    expect(env).toContain('DB_LOCALE=C.UTF-8\n');
    expect(env).toContain('RESTART_POLICY=unless-stopped\n');
    expect(env).not.toContain('SERVER_IMAGE');
    expect(existsSync(join(dir, 'database', 'PG_VERSION'))).toBe(true);
    const port = Number(/^PORT=(\d+)$/m.exec(env)?.[1]);
    const dbPort = Number(/^DB_PORT=(\d+)$/m.exec(env)?.[1]);

    await dialog.getByTestId('sync-name').fill('Ada');
    await dialog.getByTestId('sync-email').fill('ada@lab.io');
    await dialog.getByTestId('sync-password').fill('correct horse battery');
    await dialog.getByTestId('sync-sign-in').click();
    await expect(dialog.getByTestId('sync-upload')).toBeVisible({ timeout: 60_000 });

    // The server card: running, built in; Stop stops the server and its database.
    await window.keyboard.press('Escape');
    await window.getByTestId('sync-indicator').click();
    const card = window.getByTestId('sync-dialog').getByTestId('server-card');
    await expect(card.getByTestId('server-state')).toHaveText('Running', { timeout: 30_000 });
    await expect(card.getByTestId('server-builtin-note')).toBeVisible();
    await expect(card.getByTestId('server-auto-quit')).toHaveCount(0);
    await card.getByTestId('server-stop').click();
    await expect(card.getByTestId('server-state')).toHaveText('Stopped', { timeout: 60_000 });
    expect(await listening(port)).toBe(false);
    expect(await listening(dbPort)).toBe(false);
    expect(readFileSync(join(dir, '.env'), 'utf8')).toContain('STOPPED=true\n');

    await card.getByTestId('server-start').click();
    await expect(card.getByTestId('server-state')).toHaveText('Running', { timeout: 120_000 });
    const me = await fetch(`http://127.0.0.1:${port}/api/auth/config`);
    expect(((await me.json()) as { needsSetup: boolean }).needsSetup).toBe(false);

    // Quitting stops the server and its database (they run with the app).
    await quit(app);
    expect(await listening(port)).toBe(false);
    expect(await listening(dbPort)).toBe(false);
  } finally {
    delete process.env.WORKSPACE_SERVER_ENGINE;
  }
});
