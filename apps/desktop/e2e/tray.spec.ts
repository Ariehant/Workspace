/**
 * The app in the tray: closing its window keeps it running (sync, reminders), the tray lists
 * today's events, an item opens its page in a new window, and Quit really quits.
 */
import type { ElectronApplication } from '@playwright/test';
import { addProperty, addRow, cell, newDatabase, popover } from './db';
import { expect, test } from './helpers';

interface TrayProbe {
  tooltip: string;
  items: { label: string; enabled: boolean }[];
}

const tray = (app: ElectronApplication) =>
  app.evaluate(() => {
    (globalThis as { __desktopRefresh?: () => void }).__desktopRefresh?.();
    const probe = (globalThis as { __tray?: TrayProbe }).__tray;
    return probe ? { tooltip: probe.tooltip, labels: probe.items.map((i) => i.label) } : null;
  });

const clickTray = (app: ElectronApplication, label: string) =>
  app.evaluate((_electron, name) => {
    const probe = (globalThis as { __tray?: { items: { label: string; click?: () => void }[] } })
      .__tray;
    probe?.items.find((i) => i.label === name)?.click?.();
  }, label);

const today = () => {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};

test('in the tray: today’s events, still running when closed, Quit quits', async ({ launch }) => {
  const { app, window } = await launch();
  // The tests start without the tray (closing the last window quits): turn it on.
  await window.keyboard.press('Control+,');
  const settings = window.getByTestId('settings-window');
  await settings.getByRole('tab', { name: 'This computer', exact: true }).click();
  const panel = window.getByTestId('desktop-settings');
  await expect(panel.getByTestId('desktop-keep-in-tray')).not.toBeChecked();
  await panel.getByTestId('desktop-keep-in-tray').check();
  await expect(panel.getByTestId('desktop-keep-in-tray')).toBeChecked();
  await expect(panel.getByTestId('desktop-capture-command')).toContainText('--capture');
  await expect(panel.getByTestId('desktop-shortcut')).toHaveText('Ctrl+Alt+N');
  // Start at login writes the autostart entry (in the test's own config folder).
  await panel.getByTestId('desktop-open-at-login').check();
  await expect(panel.getByTestId('desktop-open-at-login')).toBeChecked();
  await panel.getByTestId('desktop-open-at-login').uncheck();
  await expect(panel.getByTestId('desktop-open-at-login')).not.toBeChecked();
  await window.keyboard.press('Escape');

  await expect.poll(() => tray(app)).toMatchObject({ tooltip: 'Workspace: Nothing today' });

  // A row dated today shows in the tray.
  await newDatabase(window, 'Plan');
  await addProperty(window, 'Date', 'When');
  await addRow(window, 'Stand-up');
  await (await cell(window, 'Stand-up', 'When')).click();
  await popover(window).getByLabel('Start date').fill(today());
  await window.keyboard.press('Escape');
  await expect
    .poll(async () => (await tray(app))?.labels ?? [])
    .toEqual([
      '1 today',
      'All day  Stand-up',
      'Open Workspace',
      'Quick Capture…',
      'Quit Workspace',
    ]);

  // Closing the window keeps the app running, and says so once.
  await window.close();
  await expect
    .poll(() => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length))
    .toBe(0);
  const notifications = await app.evaluate(
    () => (globalThis as { __notifications?: { title: string }[] }).__notifications ?? [],
  );
  expect(notifications.map((n) => n.title)).toContain('Workspace is still running');

  // The tray's item opens its page in a new window.
  const opened = app.waitForEvent('window');
  await clickTray(app, 'All day  Stand-up');
  const page = await opened;
  await expect(page.getByLabel('Page title')).toHaveValue('Stand-up');

  // Quit, from the tray.
  const closed = new Promise<void>((resolve) => app.process().once('exit', () => resolve()));
  await clickTray(app, 'Quit Workspace');
  await closed;
});
