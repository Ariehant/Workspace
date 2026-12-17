/**
 * Google Drive files: the desktop no longer signs in to Google itself (Drive is one of the
 * server's integrations). A Drive card already in a page stays: it shows what Drive said when
 * it was linked, opens the file in Drive, and is kept after a restart. Nothing offers to pick
 * Drive files on this computer any more: no Connections in Settings, no `/google drive`, no
 * "From Google Drive" in a files property.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ElectronApplication, Page } from '@playwright/test';
import { addProperty, addRow, cell, newDatabase, popover } from './db';
import { editor, expect, launchApp, quit, test, type Launched } from './helpers';

const SHEET = '1Sheet_gripperBOM-abc';

/** Links the page opens go to the system browser; note them instead. */
async function browser(app: ElectronApplication) {
  await app.evaluate(({ shell }) => {
    const seen = globalThis as unknown as { external: string[] };
    seen.external = [];
    shell.openExternal = (async (url: string) => {
      seen.external.push(url);
    }) as never;
  });
}
const external = (app: ElectronApplication) =>
  app.evaluate(() => (globalThis as unknown as { external: string[] }).external);

/** A Drive card, as a page an older version made (or another app pasted) holds it. */
async function pasteDriveCard(window: Page) {
  const html =
    `<div data-type="driveFile" data-file-id="${SHEET}" data-name="Gripper BOM"` +
    ` data-mime-type="application/vnd.google-apps.spreadsheet"></div><p></p>`;
  await editor(window).evaluate((el, html) => {
    const data = new DataTransfer();
    data.setData('text/plain', 'Gripper BOM');
    data.setData('text/html', html);
    el.dispatchEvent(
      new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }),
    );
  }, html);
}

test('google drive: cards stay as links to Drive; nothing signs in to Google here', async ({
  dataDir,
}) => {
  test.setTimeout(120_000);
  let launched: Launched | null = await launchApp(dataDir);
  try {
    let { app, window } = launched;
    await browser(app);

    // No Connections in Settings.
    await window.keyboard.press('Control+,');
    const tabs = window.getByTestId('settings-window').getByRole('tab');
    await expect(tabs.first()).toBeVisible();
    await expect(tabs.filter({ hasText: 'Connections' })).toHaveCount(0);
    await window.keyboard.press('Escape');

    await window.getByRole('button', { name: 'New page' }).click();
    await window.getByLabel('Page title').fill('Gripper');
    await window.getByLabel('Page title').press('Enter');
    await expect(editor(window)).toBeFocused();

    // `/google drive` offers no picker.
    await window.keyboard.type('/google drive');
    await expect(window.getByTestId('slash-menu')).not.toContainText('Google Drive file');
    await window.keyboard.press('Escape');
    await window.keyboard.press('Control+a');
    await window.keyboard.press('Backspace');

    // A card already there: what Drive said, and it opens in Drive.
    await pasteDriveCard(window);
    const card = window.getByTestId('drive-file');
    await expect(card).toHaveCount(1);
    await expect(card.getByTestId('drive-file-name')).toHaveText('Gripper BOM');
    await expect(card.getByTestId('drive-file-details')).toHaveText('Google Drive · Google Sheets');
    await card.getByTestId('drive-file-open').click();
    await expect
      .poll(async () => (await external(app)).at(-1))
      .toBe(`https://drive.google.com/open?id=${SHEET}`);
    await quit(app);
    launched = null;

    // Kept after a restart.
    launched = await launchApp(dataDir);
    ({ app, window } = launched);
    await window.getByTestId('sidebar-page-title').filter({ hasText: 'Gripper' }).click();
    await expect(window.getByTestId('drive-file-name')).toHaveText('Gripper BOM');
  } finally {
    if (launched) await quit(launched.app);
  }
});

test('files property: a file on this computer, and no Drive picker', async ({ dataDir }) => {
  test.setTimeout(120_000);
  const local = mkdtempSync(join(tmpdir(), 'workspace-files-'));
  const drawing = join(local, 'gripper.step');
  writeFileSync(drawing, 'ISO-10303-21;');
  let launched: Launched | null = await launchApp(dataDir);
  try {
    let { app, window } = launched;
    await app.evaluate(({ shell }) => {
      const seen = globalThis as unknown as { opened: string[] };
      seen.opened = [];
      shell.openPath = (async (path: string) => {
        seen.opened.push(path);
        return '';
      }) as never;
    });

    await newDatabase(window, 'Parts');
    await addProperty(window, 'Files & media', 'Drawings');
    await addRow(window, 'Gripper');
    await (await cell(window, 'Gripper', 'Drawings')).click();
    const filesEditor = popover(window).getByTestId('files-editor');
    await app.evaluate(
      ({ dialog }, filePaths) => {
        dialog.showOpenDialog = (async () => ({ canceled: false, filePaths })) as never;
      },
      [drawing],
    );
    await expect(filesEditor.getByRole('button', { name: 'From Google Drive' })).toHaveCount(0);
    await filesEditor.getByRole('button', { name: 'Link a file on this computer' }).click();
    await expect(filesEditor.getByText('gripper.step')).toHaveAttribute('title', drawing);
    await window.keyboard.press('Escape');

    const drawings = await cell(window, 'Gripper', 'Drawings');
    await expect(drawings.getByRole('button')).toHaveText(['gripper.step']);
    await drawings.getByRole('button', { name: /gripper\.step/ }).click();
    await expect
      .poll(() => app.evaluate(() => (globalThis as unknown as { opened: string[] }).opened))
      .toEqual([drawing]);
    await quit(app);
    launched = null;

    launched = await launchApp(dataDir);
    ({ app, window } = launched);
    await window.getByTestId('sidebar-page-title').filter({ hasText: 'Parts' }).click();
    await expect((await cell(window, 'Gripper', 'Drawings')).getByRole('button')).toHaveText([
      'gripper.step',
    ]);
  } finally {
    if (launched) await quit(launched.app);
    rmSync(local, { recursive: true, force: true });
  }
});
