/**
 * Quick capture: a small window (from `workspace-app --capture`, the tray or Settings) adds a
 * row to a database or a new page, and remembers where the last one went.
 */
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ElectronApplication, Locator, Page } from '@playwright/test';
import { newDatabase, titles } from './db';
import { expect, sidebarTitles, test } from './helpers';

const appDir = fileURLToPath(new URL('..', import.meta.url));
const electronPath = createRequire(import.meta.url)('electron') as string;

/** Launch the app again with `--capture`: the running one opens its capture window. */
function secondInstance(dataDir: string): Promise<number | null> {
  const args = [appDir, '--capture'];
  if (process.getuid?.() === 0) args.push('--no-sandbox');
  const child = spawn(electronPath, args, {
    env: {
      ...process.env,
      WORKSPACE_DATA_DIR: dataDir,
      WORKSPACE_E2E: '1',
      WORKSPACE_HUB_DIR: join(dataDir, 'hub'),
      XDG_CONFIG_HOME: join(dataDir, 'config'),
    },
    stdio: 'ignore',
  });
  return new Promise((resolve) => child.once('exit', (code) => resolve(code)));
}

/** Press a key that closes the window (the press can't finish once it has closed). */
async function pressClosing(page: Page, target: Locator, key: string) {
  const closed = page.waitForEvent('close');
  await target.press(key).catch((error: unknown) => {
    if (!page.isClosed()) throw error;
  });
  await closed;
}

/** Open quick capture from the app (as Settings → This computer's Try it does). */
const openCapture = (page: Page) => page.evaluate(() => window.workspace.desktop.openCapture());

async function captureWindow(app: ElectronApplication, open: () => Promise<unknown>) {
  const opened = app.waitForEvent('window');
  await open();
  const capture: Page = await opened;
  await expect(capture.getByTestId('quick-capture')).toBeVisible();
  await expect(capture.getByTestId('capture-title')).toBeFocused();
  return capture;
}

test('quick capture adds a row or a page, from a second launch or the app', async ({
  launch,
  dataDir,
}) => {
  const { app, window } = await launch();
  await newDatabase(window, 'Inbox');

  // A second launch with --capture hands over and exits; the running app opens the window.
  const capture = await captureWindow(app, () => secondInstance(dataDir));
  await expect(capture.getByTestId('capture-target')).toHaveValue('page');
  await capture.getByTestId('capture-title').fill('Buy servo horns');
  await capture.getByTestId('capture-target').selectOption({ label: 'Inbox' });
  await pressClosing(capture, capture.getByTestId('capture-title'), 'Enter');
  await expect(titles(window).getByText('Buy servo horns', { exact: true })).toBeVisible();

  // Again, from Settings → This computer: it remembers Inbox; this one is a page, with a note.
  const again = await captureWindow(app, () => openCapture(window));
  await expect(again.getByTestId('capture-target').locator('option:checked')).toContainText(
    'Inbox',
  );
  await again.getByTestId('capture-title').fill('Call the machine shop');
  await again.getByTestId('capture-note').fill('Ask about the 6 mm shafts');
  await again.getByTestId('capture-target').selectOption('page');
  await pressClosing(again, again.getByTestId('capture-note'), 'Control+Enter');
  await sidebarTitles(window).getByText('Call the machine shop', { exact: true }).click();
  await expect(window.getByTestId('page-editor')).toContainText('Ask about the 6 mm shafts');

  // Esc closes without adding anything.
  const third = await captureWindow(app, () => openCapture(window));
  await third.getByTestId('capture-title').fill('Never mind');
  await pressClosing(third, third.getByTestId('capture-title'), 'Escape');
  await expect(sidebarTitles(window).getByText('Never mind')).toHaveCount(0);
});
