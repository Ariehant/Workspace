/**
 * The app lock, with Workspace's own PIN (the tests have no Windows Hello or polkit agent).
 * Locked, the window shows only the lock screen (the page isn't in it at all), the tray and
 * quick capture show nothing of the workspace, a restart starts locked, and changing or turning
 * off the lock needs the PIN. Wrong PINs make it wait.
 */
import type { ElectronApplication, Page } from '@playwright/test';
import { editor, expect, quit, test } from './helpers';

const lockScreen = (window: Page) => window.getByTestId('lock-screen');

async function openLockSettings(window: Page) {
  await window.keyboard.press('Control+,');
  await window
    .getByTestId('settings-window')
    .getByRole('tab', { name: 'This computer', exact: true })
    .click();
  return window.getByTestId('lock-settings');
}

async function enterPin(window: Page, pin: string) {
  await lockScreen(window).getByTestId('lock-pin').fill(pin);
  await lockScreen(window).getByTestId('lock-unlock').click();
}

const openCapture = (page: Page) => page.evaluate(() => window.workspace.desktop.openCapture());

const trayLabels = (app: ElectronApplication) =>
  app.evaluate(() => {
    (globalThis as { __desktopRefresh?: () => void }).__desktopRefresh?.();
    const probe = (globalThis as { __tray?: { items: { label: string }[] } }).__tray;
    return probe?.items.map((i) => i.label) ?? [];
  });

test('the app lock: a PIN, Lock now, a restart, turning it off', async ({ launch }) => {
  let { app, window } = await launch();
  await window.getByRole('button', { name: 'New page' }).click();
  await window.getByLabel('Page title').fill('Secret plans');
  await window.getByLabel('Page title').press('Enter');
  await editor(window).pressSequentially('The launch codes');
  await expect(editor(window)).toContainText('The launch codes');

  // Turn it on, with a PIN (twice); keep the app in the tray too, to see what it shows.
  const settings = await openLockSettings(window);
  await window.getByTestId('desktop-keep-in-tray').check();
  await settings.getByTestId('lock-mode').selectOption('start');
  await settings.getByTestId('lock-new-pin').fill('2468');
  await settings.getByTestId('lock-new-pin-again').fill('2469');
  await expect(settings.getByTestId('lock-turn-on')).toBeDisabled();
  await settings.getByTestId('lock-new-pin-again').fill('2468');
  await settings.getByTestId('lock-turn-on').click();
  await expect(settings.getByTestId('lock-now')).toBeVisible();

  // Lock now: only the lock screen; the page isn't in the window at all.
  await settings.getByTestId('lock-now').click();
  await expect(lockScreen(window)).toBeVisible();
  await expect(window.getByText('The launch codes')).toHaveCount(0);
  await expect(window.getByRole('navigation', { name: 'Sidebar' })).toHaveCount(0);
  await expect(window).toHaveTitle('Workspace');
  await expect
    .poll(() => trayLabels(app))
    .toEqual(['Workspace is locked', 'Unlock…', 'Quit Workspace']);

  // Quick capture asks to unlock first.
  const opened = app.waitForEvent('window');
  await openCapture(window);
  const capture = await opened;
  await expect(lockScreen(capture)).toBeVisible();
  await expect(capture.getByTestId('quick-capture')).toHaveCount(0);
  await capture.close();

  // A wrong PIN is refused; the right one unlocks.
  await enterPin(window, '1111');
  await expect(lockScreen(window).getByTestId('lock-message')).toHaveText('That isn’t the PIN.');
  await enterPin(window, '2468');
  await expect(lockScreen(window)).toHaveCount(0);
  await expect(editor(window)).toContainText('The launch codes');
  await expect.poll(() => trayLabels(app)).toContain('Lock Workspace');

  // It starts locked.
  await quit(app);
  ({ app, window } = await launch());
  await expect(lockScreen(window)).toBeVisible();
  await expect(window.getByText('The launch codes')).toHaveCount(0);
  await enterPin(window, '2468');
  await expect(editor(window)).toContainText('The launch codes');

  // Turning it off needs the PIN.
  const again = await openLockSettings(window);
  await again.getByTestId('lock-mode').selectOption('off');
  await again.getByTestId('lock-proof-pin').fill('1357');
  await again.getByTestId('lock-confirm').click();
  await expect(again.getByTestId('lock-settings-message')).toHaveText('That isn’t the PIN.');
  await again.getByTestId('lock-proof-pin').fill('2468');
  await again.getByTestId('lock-confirm').click();
  await expect(again.getByTestId('lock-now')).toHaveCount(0);
  await expect(again.getByTestId('lock-mode')).toHaveValue('off');
});

test('the app lock: after 5 wrong PINs it waits', async ({ launch }) => {
  const { window } = await launch();
  const settings = await openLockSettings(window);
  await settings.getByTestId('lock-mode').selectOption('idle-5');
  await settings.getByTestId('lock-new-pin').fill('97531');
  await settings.getByTestId('lock-new-pin-again').fill('97531');
  await settings.getByTestId('lock-turn-on').click();
  await settings.getByTestId('lock-now').click();
  await expect(lockScreen(window)).toBeVisible();

  for (let i = 0; i < 4; i++) {
    await enterPin(window, '0000');
    await expect(lockScreen(window).getByTestId('lock-message')).toHaveText('That isn’t the PIN.');
  }
  await enterPin(window, '0000');
  await expect(lockScreen(window).getByTestId('lock-message')).toHaveText(
    'That isn’t the PIN. Try again in 30 s.',
  );
  // While it waits, even the right PIN isn't tried.
  await enterPin(window, '97531');
  await expect(lockScreen(window).getByTestId('lock-message')).toHaveText(
    /^Too many wrong tries\. Try again in \d+ s\.$/,
  );
  await expect(lockScreen(window)).toBeVisible();
});
