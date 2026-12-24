/**
 * The Android app (a debug build, installed on an emulator or a phone that adb sees), against a
 * test server on this computer. The emulator reaches it at 10.0.2.2. Driven through the app's
 * WebView, which debug builds let Playwright attach to:
 *
 * - connect to the server, sign up, write a page, and see it from a browser on the server;
 * - the sign-in is in the Keystore (not the WebView's storage) and survives a restart;
 * - the back button closes the sidebar drawer before anything else;
 * - Share → Workspace: text shared by another app opens the "Add to" sheet and becomes a page.
 *
 * Run: build the app (docs/mobile.md), start an emulator, then
 *   pnpm --filter @workspace/mobile test:android
 */
import { connect } from 'node:net';
import { fileURLToPath } from 'node:url';
import { startTestServer, type TestServer } from '@workspace/server/testing';
import {
  _android as android,
  chromium,
  expect,
  test,
  type AndroidDevice,
  type Page,
} from '@playwright/test';

const PKG = 'io.github.ariehant.workspace';
const HOST = process.env.WORKSPACE_ANDROID_HOST ?? '10.0.2.2';
// The web app, for checking from a browser what the phone wrote (`pnpm --filter @workspace/web build`).
const WEB_DIR = fileURLToPath(new URL('../../web/dist', import.meta.url));

let server: TestServer;
let device: AndroidDevice;

test.beforeAll(async () => {
  test.setTimeout(180_000);
  server = await startTestServer({ WEB_DIR });
  // Without adb or a device this is skipped here, but never in CI, which starts an emulator.
  const devices = (await adbRunning()) ? await android.devices({ omitDriverInstall: true }) : [];
  if (devices.length === 0 && process.env.CI) throw new Error('No Android emulator (adb devices)');
  test.skip(devices.length === 0, 'No Android device or emulator (adb devices)');
  device = devices[0]!;
});
test.afterAll(async () => {
  await device?.close();
  await server?.stop();
});

/** Is adb's server listening (it's what Playwright talks to)? */
function adbRunning(): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect(5037, '127.0.0.1');
    socket.once('connect', () => {
      socket.destroy();
      resolve(true);
    });
    socket.once('error', () => resolve(false));
  });
}

/** Start the app afresh (or with an intent) and attach to its WebView. */
async function open(extra = ''): Promise<Page> {
  await device.shell(`am force-stop ${PKG}`);
  await device.shell(`am start -W -n ${PKG}/.MainActivity ${extra}`);
  const webview = await device.webView({ pkg: PKG }, { timeout: 60_000 });
  const page = await webview.page();
  await page.waitForLoadState('domcontentloaded');
  return page;
}

test('the Android app: connect, sign up, write, restart, back button, share', async () => {
  // A clean start: no sign-in kept from an earlier run.
  await device.shell(`pm clear ${PKG}`);
  let page = await open();
  const address = server.base.replace('127.0.0.1', HOST);
  await page.getByLabel('Server address').fill(address);
  await page.getByRole('button', { name: 'Connect' }).click();
  await page.getByLabel('Name').fill('Ada');
  await page.getByLabel('Email').fill('ada@lab.io');
  await page.getByLabel('Password').fill('correct horse battery');
  await page.getByRole('button', { name: 'Create account' }).click();
  await page.getByPlaceholder('New workspace name').fill('Robotics lab');
  await page.getByRole('button', { name: 'Create' }).click();

  // A page, written on the phone.
  await page.getByRole('button', { name: /Open sidebar/ }).click();
  await page.getByRole('button', { name: 'Add a page to Robotics lab' }).click();
  await page.getByLabel('Page title').fill('From the phone');
  await page.getByLabel('Page title').press('Enter');
  await page.keyboard.type('Torque limits checked.');

  // The sign-in is in the Keystore, not the WebView's storage, and outlives a restart.
  expect(await page.evaluate(() => localStorage.getItem('workspace.app-session'))).toBeNull();
  page = await open();
  await expect(page.getByLabel('Page title')).toBeVisible({ timeout: 30_000 });

  // The back button closes the drawer first (and doesn't leave the app).
  await page.getByRole('button', { name: /Open sidebar/ }).click();
  await expect(page.getByTestId('sidebar-drawer')).toBeVisible();
  await device.shell('input keyevent KEYCODE_BACK');
  await expect(page.getByTestId('sidebar-drawer')).toHaveCount(0);
  await expect(page.getByLabel('Page title')).toBeVisible();

  // Share → Workspace: a link from another app, with its page's title.
  page = await open(
    `-a android.intent.action.SEND -t text/plain ` +
      `--es android.intent.extra.SUBJECT 'Servo tuning guide' ` +
      `--es android.intent.extra.TEXT 'https://example.com/servo'`,
  );
  const sheet = page.getByTestId('shared-sheet');
  await expect(sheet).toBeVisible({ timeout: 30_000 });
  await expect(sheet.getByTestId('capture-title')).toHaveValue('Servo tuning guide');
  await expect(sheet.getByTestId('capture-note')).toHaveValue('https://example.com/servo');
  await sheet.getByTestId('capture-add').click();
  await expect(sheet).toHaveCount(0);

  // Both reached the server: the same person, in a browser on the server's own page.
  const browser = await chromium.launch();
  const desktop = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  await desktop.goto(server.base);
  await desktop.getByLabel('Email').fill('ada@lab.io');
  await desktop.getByLabel('Password').fill('correct horse battery');
  await desktop.getByRole('button', { name: 'Sign in' }).click();
  await desktop.getByRole('button', { name: /Robotics lab/ }).click();
  const titles = desktop.getByTestId('sidebar-page-title');
  await expect(titles).toContainText(['Servo tuning guide'], { timeout: 30_000 });
  await desktop.getByTestId('sidebar-row').filter({ hasText: 'From the phone' }).click();
  await expect(desktop.getByText('Torque limits checked.')).toBeVisible({ timeout: 30_000 });
  await browser.close();
});
