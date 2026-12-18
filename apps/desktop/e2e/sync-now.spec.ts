/**
 * Sync now (the default): through the local hub, a desktop's changes reach the server only
 * when the person syncs (the Sync now button or Ctrl+S), and other devices' changes arrive on
 * their next sync. Two desktops, each with its own hub, against a real server.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Page } from '@playwright/test';
import { startTestServer, type TestServer } from '../../server/src/testing';
import { editor, expect, launchApp, sidebarTitles, test, type Launched } from './helpers';

test.describe.configure({ mode: 'serial' });

const MANUAL = { WORKSPACE_SYNC_AUTO: '0' };
const PASSWORD = 'correct horse battery';

let server: TestServer | null = null;
let root: string;
let a: Launched | null = null;
let b: Launched | null = null;

test.beforeAll(async () => {
  test.setTimeout(180_000);
  server = await startTestServer();
  root = mkdtempSync(join(tmpdir(), 'workspace-sync-now-'));
});

test.afterAll(async () => {
  await a?.app.close().catch(() => {});
  await b?.app.close().catch(() => {});
  await server?.stop();
  if (root) rmSync(root, { recursive: true, force: true });
});

const indicator = (window: Page) => window.getByTestId('sync-indicator');
const syncNow = (window: Page) => window.getByTestId('sync-now');

/** Sync (by the button, or Ctrl+S) and wait until that sync has finished. */
async function sync(window: Page, how: 'button' | 'keys' = 'button') {
  const before = await indicator(window).getAttribute('data-synced-at');
  if (how === 'button') await syncNow(window).click();
  else await window.keyboard.press('Control+s');
  await expect
    .poll(() => indicator(window).getAttribute('data-synced-at'), { timeout: 20_000 })
    .not.toBe(before);
  await expect(indicator(window)).toHaveText('Synced', { timeout: 20_000 });
}

async function openPage(window: Page, title: string) {
  await sidebarTitles(window)
    .filter({ hasText: new RegExp(`^${title}$`) })
    .first()
    .click();
  await expect(window.getByLabel('Page title')).toHaveValue(title);
}

test('a desktop puts its workspace on the server; another takes it', async () => {
  test.setTimeout(120_000);
  a = await launchApp(join(root, 'a'), MANUAL);
  const A = a.window;
  await A.getByRole('button', { name: 'New page' }).click();
  await A.getByLabel('Page title').fill('Gearbox');
  await A.getByLabel('Page title').press('Enter');
  await expect(editor(A)).toBeFocused();
  await A.keyboard.type('Ratio 1:50.');

  await indicator(A).click();
  const dialog = A.getByTestId('sync-dialog');
  await dialog.getByTestId('sync-server').fill(server!.base);
  await dialog.getByRole('button', { name: 'Continue' }).click();
  await dialog.getByTestId('sync-name').fill('Ada');
  await dialog.getByTestId('sync-email').fill('ada@lab.io');
  await dialog.getByTestId('sync-password').fill(PASSWORD);
  await dialog.getByTestId('sync-sign-in').click();
  await dialog.getByTestId('sync-workspace-name').fill('Robotics lab');
  await dialog.getByTestId('sync-start').click();
  await expect(dialog).toBeHidden();
  // Starting to sync is a sync: everything goes up at once.
  await expect(indicator(A)).toHaveText('Synced', { timeout: 20_000 });
  await indicator(A).click();
  await expect(dialog).toContainText('until you sync');
  await expect(dialog.getByTestId('sync-changes-to-send')).toHaveText('0');
  await A.keyboard.press('Escape');

  b = await launchApp(join(root, 'b'), MANUAL);
  const B = b.window;
  await indicator(B).click();
  const dialogB = B.getByTestId('sync-dialog');
  await dialogB.getByTestId('sync-server').fill(server!.base);
  await dialogB.getByRole('button', { name: 'Continue' }).click();
  await dialogB.getByTestId('sync-email').fill('ada@lab.io');
  await dialogB.getByTestId('sync-password').fill(PASSWORD);
  await dialogB.getByTestId('sync-sign-in').click();
  await dialogB.getByTestId('sync-remote-Robotics lab').click();
  await dialogB.getByTestId('sync-replace').check();
  const closed = b.app.waitForEvent('close');
  await dialogB.getByTestId('sync-start').click();
  await closed;
  b = await launchApp(join(root, 'b'), MANUAL);
  // Its first sync brings the server's workspace.
  await expect(sidebarTitles(b.window).filter({ hasText: /^Gearbox$/ })).toHaveCount(1, {
    timeout: 30_000,
  });
  await expect(indicator(b.window)).toHaveText('Synced', { timeout: 20_000 });
});

test('changes wait on this computer until Sync now, then reach the other device on its sync', async () => {
  test.setTimeout(120_000);
  const A = a!.window;
  const B = b!.window;
  await openPage(A, 'Gearbox');
  await openPage(B, 'Gearbox');
  await expect(editor(B)).toContainText('Ratio 1:50.');

  // A writes: kept on A's computer, counted, waiting.
  await editor(A).click();
  await A.keyboard.press('Control+End');
  await A.keyboard.type(' Backlash under 3 arcmin.');
  await expect(indicator(A)).toHaveText(/^\d+ changes? to sync$/, { timeout: 10_000 });
  await expect(syncNow(A)).toBeVisible();

  // B syncs: nothing new yet (A hasn't).
  await sync(B);
  await expect(editor(B)).not.toContainText('Backlash');

  // Ctrl+S on A sends it; B's next sync brings it.
  await sync(A, 'keys');
  await sync(B);
  await expect(editor(B)).toContainText('Ratio 1:50. Backlash under 3 arcmin.');

  // And the other way: B renames it, syncs; A gets it on its sync.
  await B.getByLabel('Page title').fill('Gearbox v2');
  await expect(indicator(B)).toHaveText(/changes? to sync/, { timeout: 10_000 });
  await sync(B, 'keys');
  await expect(sidebarTitles(A).filter({ hasText: 'Gearbox v2' })).toHaveCount(0);
  await sync(A);
  await expect(sidebarTitles(A).filter({ hasText: 'Gearbox v2' })).toHaveCount(1);
});

test('paused, nothing reaches the server, even after a restart, until Resume', async () => {
  test.setTimeout(120_000);
  const A = a!.window;
  const B = b!.window;
  await indicator(A).click();
  const dialog = A.getByTestId('sync-dialog');
  await dialog.getByTestId('sync-pause').click();
  await expect(dialog.getByTestId('sync-paused-note')).toBeVisible();
  await expect(dialog.getByTestId('sync-resume')).toBeVisible();
  await expect(syncNow(A)).toBeHidden();
  await A.keyboard.press('Escape');
  await expect(indicator(A)).toHaveText(/^Sync paused/);

  // A writes while paused: kept on A's computer; Ctrl+S doesn't send it.
  await openPage(A, 'Gearbox v2');
  await editor(A).click();
  await A.keyboard.press('Control+End');
  await A.keyboard.type(' Paused note.');
  await expect(indicator(A)).toHaveText(/^Sync paused · \d+ changes? waiting$/, {
    timeout: 10_000,
  });
  await A.keyboard.press('Control+s');
  await openPage(B, 'Gearbox v2');
  await sync(B);
  await expect(editor(B)).not.toContainText('Paused note');

  // Still paused after a restart.
  await a!.app.close();
  a = await launchApp(join(root, 'a'), MANUAL);
  const A2 = a.window;
  await expect(indicator(A2)).toHaveText(/^Sync paused/, { timeout: 20_000 });

  // Resume, sync: it reaches B on B's next sync.
  await indicator(A2).click();
  await A2.getByTestId('sync-dialog').getByTestId('sync-resume').click();
  await expect(A2.getByTestId('sync-dialog').getByTestId('sync-pause')).toBeVisible();
  await A2.keyboard.press('Escape');
  await expect(indicator(A2)).toHaveText(/changes? to sync/, { timeout: 20_000 });
  await sync(A2);
  await sync(B);
  await expect(editor(B)).toContainText('Paused note.');
});
