import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ElectronApplication } from '@playwright/test';
import { editor, expect, launchApp, quit, test } from './helpers';

// The other tests skip the first-run welcome; these turn it on.
const WELCOME = { WORKSPACE_E2E_WELCOME: '1' };

let apps: ElectronApplication[] = [];
test.afterEach(async () => {
  await Promise.all(apps.map((app) => app.close().catch(() => {})));
  apps = [];
});

async function start(dataDir: string) {
  const launched = await launchApp(dataDir, WELCOME);
  apps.push(launched.app);
  return launched;
}

test('a new install is welcomed once: the look, where the work lives, then the app', async ({
  dataDir,
}, testInfo) => {
  const first = await start(dataDir);
  const { app } = first;
  let { window } = first;
  const tour = window.getByTestId('welcome-tour');
  await expect(tour).toBeVisible();
  await expect(tour.getByRole('heading', { name: 'Welcome to Workspace' })).toBeVisible();
  await expect(window.getByTestId('welcome-mark')).toBeVisible();
  await expect(tour.getByRole('button', { name: 'Get started' })).toBeFocused();
  // The mark draws itself in, then the words rise: all of it finishes.
  await expect
    .poll(() =>
      window.evaluate(
        () => document.getAnimations().filter((a) => a.playState === 'running').length,
      ),
    )
    .toBe(0);
  await expect(tour.getByText('Notes, docs and databases')).toBeVisible();
  await window.screenshot({ path: testInfo.outputPath('welcome.png') });

  await tour.getByRole('button', { name: 'Get started' }).click();
  await expect(tour.getByRole('heading', { name: 'How should it look?' })).toBeVisible();
  await tour.getByTestId('welcome-theme-dark').click();
  await expect(tour.getByTestId('welcome-theme-dark')).toHaveAttribute('aria-checked', 'true');
  await expect(window.locator('html')).toHaveAttribute('data-theme', 'dark');

  await tour.getByRole('button', { name: 'Next' }).click();
  await expect(tour.getByRole('heading', { name: 'Where should your work live?' })).toBeVisible();
  await expect(tour.getByTestId('welcome-where-here')).toHaveAttribute('aria-checked', 'true');
  // Back keeps the choice made.
  await tour.getByRole('button', { name: 'Back' }).click();
  await expect(tour.getByTestId('welcome-theme-dark')).toHaveAttribute('aria-checked', 'true');
  await tour.getByRole('button', { name: 'Next' }).click();

  await tour.getByRole('button', { name: 'Next' }).click();
  await expect(tour.getByRole('heading', { name: 'Bring your notes in?' })).toBeVisible();
  await tour.getByRole('button', { name: 'Done' }).click();

  await expect(tour).toBeHidden();
  await expect(window.getByLabel('Page title')).toHaveValue('Getting started');
  await expect(editor(window)).toContainText('Welcome! This is your workspace.');

  // Once: the next start goes straight to the app, in the look chosen.
  await quit(app);
  apps = [];
  ({ window } = await start(dataDir));
  await expect(window.getByLabel('Page title')).toHaveValue('Getting started');
  await expect(window.locator('html')).toHaveAttribute('data-theme', 'dark');
  await expect(window.getByTestId('welcome-tour')).toHaveCount(0);
});

test('Esc skips the welcome, and "a server too" ends in Sync settings', async ({ dataDir }) => {
  let { app, window } = await start(dataDir);
  await expect(window.getByTestId('welcome-tour')).toBeVisible();
  await window.keyboard.press('Escape');
  await expect(window.getByTestId('welcome-tour')).toBeHidden();
  await expect(window.getByLabel('Page title')).toHaveValue('Getting started');
  await quit(app);
  apps = [];

  // A second new install, choosing sync.
  const other = mkdtempSync(join(tmpdir(), 'workspace-e2e-'));
  ({ app, window } = await start(other));
  const tour = window.getByTestId('welcome-tour');
  await tour.getByRole('button', { name: 'Get started' }).click();
  await tour.getByRole('button', { name: 'Next' }).click();
  await tour.getByTestId('welcome-where-sync').click();
  await tour.getByRole('button', { name: 'Next' }).click();
  await tour.getByRole('button', { name: 'Done' }).click();
  await expect(tour).toBeHidden();
  await expect(window.getByTestId('sync-dialog')).toBeVisible();
  await expect(window.getByRole('tab', { name: 'Sync' })).toHaveAttribute('aria-selected', 'true');
  await quit(app);
  apps = [];
  rmSync(other, { recursive: true, force: true });
});
