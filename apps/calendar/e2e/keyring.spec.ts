/**
 * Credentials: a server's address must be https:// unless it's this computer, and with no
 * secure keyring a token lasts this run only (nothing secret is written; one an older version
 * saved weakly is used for the run, then taken off disk).
 */
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { addDays, startOfWeek, today } from '../src/shared/dates';
import { closeApp, connect, expect, test } from './helpers';

/** As in CI: no keyring, and no fixed-key stand-in for one. */
const NO_KEYRING = { CALENDAR_E2E_PLAIN_KEYRING: '0' };
const INSECURE =
  "This server isn't using HTTPS, so signing in would send your password unprotected. Use its https:// address.";
const NOTE =
  "This computer has no secure keyring, so you'll need to sign in again after restarting Workspace Calendar.";

const day = addDays(startOfWeek(today(), 1), 2);

/** What's saved for each account's token (the app is closed). */
function savedTokens(dataDir: string): string[] {
  const db = new DatabaseSync(join(dataDir, 'calendar.db'));
  try {
    return (db.prepare('SELECT token FROM accounts').all() as { token: string }[]).map(
      (r) => r.token,
    );
  } finally {
    db.close();
  }
}

test('refuses a plain-HTTP server on another computer', async ({ launch }) => {
  const { window } = await launch();
  await window.getByRole('main').getByRole('button', { name: 'Connect Workspace' }).click();
  const dialog = window.getByRole('dialog', { name: 'Connect Workspace' });
  await expect(dialog.getByTestId('keyring-note')).toHaveCount(0);
  await dialog.getByLabel('Server address').fill('http://notes.example.com');
  await dialog.getByLabel('Integration token').fill('ntn_secret');
  await dialog.getByRole('button', { name: 'Connect' }).click();
  await expect(dialog.getByText(INSECURE)).toBeVisible();
});

test('with no keyring, a token lasts this run only', async ({ launch, dataDir, seed, v1 }) => {
  const db = await v1.database('Keyring plans');
  await v1.row(db, 'Lab tour', { start: `${day}T10:00`, end: `${day}T11:00` });

  const first = await launch(NO_KEYRING);
  await first.window.getByRole('main').getByRole('button', { name: 'Connect Workspace' }).click();
  const dialog = first.window.getByRole('dialog', { name: 'Connect Workspace' });
  await expect(dialog.getByTestId('keyring-note')).toHaveText(NOTE);
  await first.window.keyboard.press('Escape');
  await connect(first, seed.base, seed.integration.token, 'Keyring plans');
  const grid = first.window.getByRole('region', { name: 'Calendar' });
  await expect(grid.getByRole('button', { name: /^Lab tour/ })).toBeVisible();
  const sidebar = first.window.getByRole('navigation', { name: 'Sidebar' });
  await expect(sidebar.getByTestId('keyring-note')).toHaveText(NOTE);
  await closeApp(first.app);

  const [token] = savedTokens(dataDir);
  expect(JSON.parse(token!)).toMatchObject({ enc: 'session' });
  expect(token).not.toContain(seed.integration.token);

  // After a restart the saved events show, and the account asks for its token again.
  const again = await launch(NO_KEYRING);
  await expect(
    again.window.getByRole('navigation', { name: 'Sidebar' }).getByRole('alert'),
  ).toContainText("can't be read");
});

test('a token sealed with the fixed key by an older version is used, then taken off disk', async ({
  launch,
  dataDir,
  seed,
  v1,
}) => {
  const db = await v1.database('Old plans');
  await v1.row(db, 'Old review', { start: `${day}T14:00`, end: `${day}T15:00` });
  // Saved as before: with the fixed-key "encryption" a system with no keyring has.
  const first = await launch();
  await connect(first, seed.base, seed.integration.token, 'Old plans');
  await closeApp(first.app);
  expect(JSON.parse(savedTokens(dataDir)[0]!)).toMatchObject({ enc: 'os' });

  const again = await launch(NO_KEYRING);
  await v1.row(db, 'New review', { start: `${day}T16:00`, end: `${day}T17:00` });
  // The token still works this run...
  const grid = again.window.getByRole('region', { name: 'Calendar' });
  await expect(grid.getByRole('button', { name: /^New review/ })).toBeVisible();
  await closeApp(again.app);
  // ...and is no longer on disk.
  expect(JSON.parse(savedTokens(dataDir)[0]!)).toMatchObject({ enc: 'session' });
});
