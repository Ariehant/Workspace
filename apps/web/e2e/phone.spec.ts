/**
 * Workspace on a phone.
 *
 * - In a phone's browser: the sidebar is a drawer, closed until asked for, and it closes once
 *   a page is opened from it.
 * - The phone apps' build (`vite build --mode app`, dist-app), served the way the Android app
 *   serves it (https://localhost): it connects to a server on another origin, signs in with a
 *   token, syncs over a ticketed socket, and what it writes reaches the server.
 *
 * WORKSPACE_SHOTS=<dir> also saves the docs' phone screenshots (phone-page, phone-drawer).
 */
import { existsSync, readFileSync } from 'node:fs';
import { extname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';
import { devices, expect, test, type Page } from '@playwright/test';
import { startServer, type TestServer } from './server';

const distApp = fileURLToPath(new URL('../dist-app', import.meta.url));
const TYPES: Record<string, string> = {
  '.html': 'text/html',
  '.js': 'text/javascript',
  '.css': 'text/css',
  '.svg': 'image/svg+xml',
  '.wasm': 'application/wasm',
  '.woff2': 'font/woff2',
};

let server: TestServer;
const shots = process.env.WORKSPACE_SHOTS;
const shot = async (page: Page, name: string) => {
  if (shots) await page.screenshot({ path: join(shots, `${name}.png`) });
};

test.beforeAll(async () => {
  test.setTimeout(120_000);
  server = await startServer({ SIGNUP: 'open' });
});
test.afterAll(async () => {
  await server?.stop();
});

test.use({
  ...devices['Pixel 7'],
  launchOptions: {
    ...(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {}),
    // The app's page here is served by Playwright (no address), so Chromium counts it as a
    // public site and won't let it reach the test server on 127.0.0.1. A phone's WebView
    // loads it from the app itself; let it through, as there.
    args: ['--disable-features=LocalNetworkAccessChecks,BlockInsecurePrivateNetworkRequests'],
  },
});

async function createAccount(page: Page, email: string) {
  // The server's first account is made at once; later ones switch the form to it.
  await expect(page.getByLabel('Email')).toBeVisible();
  const toggle = page.getByRole('button', { name: 'Create an account' });
  if (await toggle.isVisible()) await toggle.click();
  await page.getByLabel('Name').fill('Ada');
  await page.getByLabel('Email').fill(email);
  await page.getByLabel('Password').fill('correct horse battery');
  await page.getByRole('button', { name: 'Create account' }).click();
  await page.getByPlaceholder('New workspace name').fill('Robotics lab');
  await page.getByRole('button', { name: 'Create' }).click();
}

test('in a phone’s browser, the sidebar is a drawer', async ({ page }) => {
  await page.goto(server.base);
  await createAccount(page, 'ada@lab.io');
  await expect(page.getByLabel('Page title')).toBeVisible();

  // Closed at first: the page has the whole screen.
  await expect(page.getByTestId('sidebar-drawer')).toHaveCount(0);
  await shot(page, 'phone-page');
  await page.getByRole('button', { name: /Open sidebar/ }).click();
  const drawer = page.getByTestId('sidebar-drawer');
  await expect(drawer).toBeVisible();
  if (shots) {
    await page.waitForTimeout(400); // the drawer's slide-in
    await shot(page, 'phone-drawer');
  }
  const box = await drawer.boundingBox();
  expect(box!.width).toBeLessThanOrEqual(page.viewportSize()!.width * 0.86);

  // The backdrop closes it.
  await page.getByTestId('sidebar-backdrop').click({ position: { x: 380, y: 400 } });
  await expect(drawer).toHaveCount(0);

  // Opening a page from it closes it too.
  await page.getByRole('button', { name: /Open sidebar/ }).click();
  await page.getByRole('button', { name: 'Add a page to Robotics lab' }).click();
  await expect(page.getByTestId('sidebar-drawer')).toHaveCount(0);
  await page.getByLabel('Page title').fill('Gripper notes');
  await page.getByLabel('Page title').press('Enter');
  await page.getByRole('button', { name: /Open sidebar/ }).click();
  await expect(page.getByTestId('sidebar-page-title')).toContainText(['Gripper notes']);
});

test('the phone app connects to a server, signs in with a token and syncs', async ({
  page,
  browser,
}) => {
  test.skip(
    !existsSync(join(distApp, 'index.html')),
    'Build it first: pnpm --filter @workspace/web build:app',
  );
  test.setTimeout(120_000);
  // Serve dist-app at https://localhost, as the Android app's WebView does.
  await page.route('https://localhost/**', async (route) => {
    const { pathname } = new URL(route.request().url());
    let file = normalize(join(distApp, decodeURIComponent(pathname)));
    if (!file.startsWith(distApp) || !existsSync(file) || !extname(file)) {
      file = join(distApp, 'index.html');
    }
    await route.fulfill({
      body: readFileSync(file),
      contentType: TYPES[extname(file)] ?? 'application/octet-stream',
    });
  });
  const cookies: string[] = [];
  page.on('request', (request) => {
    if (request.url().startsWith(server.base)) {
      const cookie = request.headers().cookie;
      if (cookie) cookies.push(cookie);
    }
  });

  await page.goto('https://localhost/');
  await page.getByLabel('Server address').fill(server.base);
  await page.getByRole('button', { name: 'Connect' }).click();
  await expect(page.getByText(new URL(server.base).host)).toBeVisible();
  // A plain http:// server is said to be unencrypted.
  await expect(page.getByTestId('unencrypted-server')).toBeVisible();
  await createAccount(page, 'grace@lab.io');

  // A page, written in the app.
  await page.getByRole('button', { name: /Open sidebar/ }).click();
  await page.getByRole('button', { name: 'Add a page to Robotics lab' }).click();
  await page.getByLabel('Page title').fill('From the phone');
  await page.getByLabel('Page title').press('Enter');
  // Enter moves to the page's text; typing before it gets there goes into the title.
  await expect(page.getByTestId('page-editor')).toBeFocused();
  await page.keyboard.type('Torque limits checked.');
  await expect(page.getByTestId('page-editor')).toContainText('Torque limits checked.');

  // It reached the server: the same person, in a browser on the server's own page, sees it.
  const computer = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const desktop = await computer.newPage();
  await desktop.goto(server.base);
  await desktop.getByLabel('Email').fill('grace@lab.io');
  await desktop.getByLabel('Password').fill('correct horse battery');
  await desktop.getByRole('button', { name: 'Sign in' }).click();
  await desktop.getByRole('button', { name: /Robotics lab/ }).click();
  await desktop.getByTestId('sidebar-row').filter({ hasText: 'From the phone' }).click();
  await expect(desktop.getByText('Torque limits checked.')).toBeVisible({ timeout: 20_000 });
  await computer.close();

  // The app never sent a cookie to the server; its sign-in stays after a restart.
  expect(cookies).toEqual([]);
  await page.reload();
  await expect(page.getByLabel('Page title')).toBeVisible();
});
