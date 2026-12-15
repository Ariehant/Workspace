/**
 * Credentials: a server's address must be https:// unless it's this computer, and with no
 * secure keyring the sign-in lasts this run only (nothing is written to disk; a token an older
 * version saved in plain text is used once, then removed). Against a stand-in server.
 */
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { ElectronApplication, Page } from '@playwright/test';
import { expect, launchApp, quit, test } from './helpers';

/** As in CI: no keyring, and no fixed-key stand-in for one. */
const NO_KEYRING = { WORKSPACE_E2E_PLAIN_KEYRING: '0' };
const INSECURE =
  "This server isn't using HTTPS, so signing in would send your password unprotected. Use its https:// address.";

/** Apps these tests start themselves (with their own environment): closed if a test fails. */
const running: ElectronApplication[] = [];
test.afterEach(async () => {
  for (const app of running.splice(0)) await app.close().catch(() => {});
});
async function start(dataDir: string, env: Record<string, string> = {}) {
  const launched = await launchApp(dataDir, env);
  running.push(launched.app);
  return launched;
}

/** Just enough of a Workspace server to sign in; notes the tokens it's sent. */
async function standIn() {
  const tokens: string[] = [];
  const server = createServer((req, res) => {
    const auth = req.headers.authorization;
    if (auth) tokens.push(auth);
    const json = (status: number, body: unknown) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    if (req.url === '/api/auth/config') {
      return json(200, { signup: 'disabled', needsSetup: false, providers: [] });
    }
    if (req.url === '/api/auth/login' && req.method === 'POST') {
      return json(200, {
        user: { id: 'u1', email: 'ada@lab.io', name: 'Ada' },
        token: 'new-token',
      });
    }
    if (req.url === '/api/workspaces' && auth) {
      return json(200, { workspaces: [{ id: 'w1', name: 'Lab', role: 'owner' }] });
    }
    json(401, { error: 'unauthorized', message: 'Sign in.' });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    base: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    tokens,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

/** The app's settings on disk (the app is closed). */
function settings(dataDir: string, write: Record<string, unknown> = {}) {
  const db = new DatabaseSync(join(dataDir, 'workspace.db'));
  try {
    for (const [key, value] of Object.entries(write)) {
      db.prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)').run(
        key,
        JSON.stringify(value),
      );
    }
    const rows = db.prepare('SELECT key, value FROM settings').all() as {
      key: string;
      value: string;
    }[];
    return Object.fromEntries(rows.map((r) => [r.key, JSON.parse(r.value) as unknown]));
  } finally {
    db.close();
  }
}

const openSync = async (window: Page) => {
  await window.getByTestId('sync-indicator').click();
  return window.getByTestId('sync-dialog');
};

test('refuses a plain-HTTP server on another computer', async ({ launch }) => {
  const { window } = await launch();
  const dialog = await openSync(window);
  await dialog.getByTestId('sync-server').fill('http://notes.example.com');
  await dialog.getByRole('button', { name: 'Continue' }).click();
  await expect(dialog.getByTestId('sync-error')).toHaveText(INSECURE);
});

test('with no keyring, the sign-in lasts this run and nothing is saved', async ({ dataDir }) => {
  const server = await standIn();
  try {
    let { app, window } = await start(dataDir, NO_KEYRING);
    let dialog = await openSync(window);
    await dialog.getByTestId('sync-server').fill(server.base);
    await dialog.getByRole('button', { name: 'Continue' }).click();
    await expect(dialog.getByTestId('keyring-note')).toHaveText(
      'This computer has no secure keyring, so you’ll need to sign in again after restarting Workspace.',
    );
    await dialog.getByTestId('sync-email').fill('ada@lab.io');
    await dialog.getByTestId('sync-password').fill('correct horse battery');
    await dialog.getByTestId('sync-sign-in').click();
    // Signed in: the token works this run.
    await expect(dialog.getByTestId('sync-remote-Lab')).toBeVisible();
    expect(server.tokens).toContain('Bearer new-token');
    await quit(app);

    const saved = settings(dataDir);
    expect(saved['sync.account']).toMatchObject({ email: 'ada@lab.io', server: server.base });
    expect(saved['sync.token']).toBeUndefined();
    expect(JSON.stringify(saved)).not.toContain('new-token');

    // After a restart: sign in again.
    ({ app, window } = await start(dataDir, NO_KEYRING));
    await expect(window.getByTestId('sync-indicator')).toHaveText('Sync is off');
    dialog = await openSync(window);
    await expect(dialog.getByTestId('sync-server')).toBeVisible();
    await quit(app);
  } finally {
    await server.close();
  }
});

test('a token saved in plain text by an older version is used, then removed', async ({
  dataDir,
}) => {
  const server = await standIn();
  try {
    await quit((await start(dataDir, NO_KEYRING)).app);
    settings(dataDir, {
      'sync.account': { id: 'u1', email: 'ada@lab.io', name: 'Ada', server: server.base },
      'sync.token': { enc: 'plain', value: 'old-token' },
    });

    const { app, window } = await start(dataDir, NO_KEYRING);
    const dialog = await openSync(window);
    await expect(dialog.getByTestId('sync-remote-Lab')).toBeVisible();
    expect(server.tokens).toContain('Bearer old-token');
    await quit(app);
    expect(settings(dataDir)['sync.token']).toBeUndefined();
  } finally {
    await server.close();
  }
});

test('sends no token to a plain-HTTP server saved earlier', async ({ dataDir }) => {
  await quit((await start(dataDir)).app);
  settings(dataDir, {
    'sync.account': {
      id: 'u1',
      email: 'ada@lab.io',
      name: 'Ada',
      server: 'http://notes.example.com',
    },
    'sync.token': { enc: 'plain', value: 'old-token' },
  });
  const { app, window } = await start(dataDir);
  const dialog = await openSync(window);
  await expect(dialog.getByTestId('sync-error')).toHaveText(INSECURE);
  await quit(app);
});
