/**
 * Encrypted teamspaces in two browsers. Ada makes one (its limits listed first); her
 * browser loads the secure core (WASM, under the app's CSP), becomes a device and makes the
 * first key. What she writes there reaches the server sealed: its database never holds the
 * words. Lin's browser gets the key from Ada's open tab, reads the page, and his edit
 * reaches her, sealed too.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test, type Page } from '@playwright/test';
import { startServer, type TestServer } from './server';

let server: TestServer;
/** Set WORKSPACE_SHOTS=<dir> to save screenshots. */
const shotsDir = process.env.WORKSPACE_SHOTS;

async function shot(page: Page, name: string) {
  if (!shotsDir) return;
  mkdirSync(shotsDir, { recursive: true });
  await page.waitForTimeout(250);
  await page.screenshot({ path: join(shotsDir, `${name}.png`) });
}

/** The app is built with the secure core only where `build:native` ran first. */
const coreBuilt = existsSync(
  fileURLToPath(new URL('../../../packages/native/dist/wasm-web/ws_wasm.js', import.meta.url)),
);
// CI builds it first (WORKSPACE_NATIVE=required): there it must run, not skip.
test.skip(
  !coreBuilt && process.env.WORKSPACE_NATIVE !== 'required',
  'the secure core is not built (pnpm --filter @workspace/native build:native)',
);

test.beforeAll(async () => {
  test.setTimeout(120_000);
  server = await startServer({ E2E_TEAMSPACES: 'on' });
});
test.afterAll(async () => {
  await server?.stop();
});

async function signUp(page: Page, name: string, email: string) {
  await page.getByLabel('Name').fill(name);
  await page.getByLabel('Email').fill(email);
  await page.getByLabel('Password').fill('correct horse battery');
  await page.getByRole('button', { name: 'Create account' }).click();
}

/** A count from the test server's database. */
function query(sql: string): number {
  const out = spawnSync('psql', [server.databaseUrl, '-tAc', sql], { encoding: 'utf8' });
  if (out.status !== 0) throw new Error(out.stderr);
  return Number(out.stdout.trim());
}

/** Whether the server has these bytes anywhere it keeps updates, plain or sealed. */
function stored(text: string): boolean {
  const hex = Buffer.from(text).toString('hex');
  const where = `WHERE position('\\x${hex}'::bytea in data) > 0`;
  return (
    query(`SELECT count(*) FROM doc_updates ${where}`) +
      query(`SELECT count(*) FROM sealed_updates ${where}`) >
    0
  );
}

test('an encrypted teamspace: sealed on the server, keys handed between browsers', async ({
  browser,
}) => {
  test.setTimeout(180_000);
  const errors: string[] = [];
  const watch = (page: Page, who: string) => {
    page.on('pageerror', (error) => errors.push(`[${who}] ${error}`));
    page.on('console', (m) => {
      if (m.type() === 'error' && /Content Security Policy|WebAssembly/i.test(m.text())) {
        errors.push(`[${who}] ${m.text()}`);
      }
    });
  };
  const ada = await browser.newPage();
  watch(ada, 'ada');
  await ada.goto(server.base);
  await signUp(ada, 'Ada', 'ada@lab.io');
  await ada.getByPlaceholder('New workspace name').fill('Robotics lab');
  await ada.getByRole('button', { name: 'Create' }).click();
  await expect(ada.getByTestId('sidebar-page-title')).toHaveText(['Getting started']);

  // Lin joins the workspace.
  await ada.getByRole('button', { name: 'Members', exact: true }).click();
  const members = ada.getByTestId('members-dialog');
  await members.getByLabel('Emails to invite').fill('lin@lab.io');
  await members.getByRole('button', { name: 'Invite' }).click();
  const link = await members.getByLabel('Invite link for lin@lab.io').inputValue();
  await ada.keyboard.press('Escape');
  const lin = await (await browser.newContext()).newPage();
  watch(lin, 'lin');
  await lin.goto(link);
  await lin.getByLabel('Name').fill('Lin');
  await lin.getByLabel('Password').fill('another good password');
  await lin.getByRole('button', { name: 'Create account' }).click();
  await expect(lin.getByTestId('workspace-name')).toHaveText('Robotics lab');

  // Ada makes an encrypted teamspace for everyone: what it can't do is listed first.
  await ada.getByRole('button', { name: 'New teamspace' }).click({ force: true });
  const dialog = ada.getByTestId('new-teamspace-dialog');
  await dialog.getByLabel('Teamspace name').fill('Vault');
  await dialog.getByLabel('Everyone in the workspace').selectOption('edit');
  await dialog.getByLabel('End-to-end encrypted').check();
  await expect(dialog.getByTestId('encrypted-limits')).toContainText('AI apps');
  await shot(ada, 'encrypted-1-new-teamspace');
  await dialog.getByRole('button', { name: 'Create' }).click();
  const vault = (page: Page) =>
    page.getByTestId('sidebar-section-teamspace').filter({ hasText: 'Vault' });
  await expect(vault(ada).getByTestId('sidebar-e2e-lock')).toBeVisible();

  // Her page in it: shown to her as written, stored sealed.
  await ada.getByRole('button', { name: 'Add a page to Vault' }).click({ force: true });
  await ada.getByLabel('Page title').fill('Gripper torque limits');
  await ada.getByLabel('Page title').press('Enter');
  await ada.keyboard.insertText('Wrist joint stays under 4.2 Nm.');
  await expect(ada.getByText('Wrist joint stays under 4.2 Nm.')).toBeVisible();
  // Outside it, as before.
  await ada.getByRole('button', { name: 'New page' }).click();
  await ada.getByLabel('Page title').fill('Lunch rota');
  await ada.getByLabel('Page title').press('Enter');
  await ada.keyboard.insertText('Pizza on Fridays.');
  await expect.poll(() => stored('Pizza on Fridays.'), { timeout: 20_000 }).toBe(true);
  // The vault page did reach the server, sealed:
  expect(query('SELECT count(*) FROM sealed_updates')).toBeGreaterThan(0);
  expect(stored('Wrist joint stays under 4.2 Nm.')).toBe(false);
  expect(stored('Gripper torque limits')).toBe(false);

  // Lin's browser gets the key from Ada's (open) tab, and reads the page.
  await expect(vault(lin).getByTestId('sidebar-e2e-lock')).toBeVisible({ timeout: 20_000 });
  await expect(vault(lin).getByTestId('sidebar-e2e-waiting')).toHaveCount(0, { timeout: 30_000 });
  await vault(lin).getByText('Gripper torque limits').click({ timeout: 20_000 });
  await expect(lin.getByText('Wrist joint stays under 4.2 Nm.')).toBeVisible({ timeout: 20_000 });
  // His edit reaches her (on the page again), sealed too.
  await vault(ada).getByText('Gripper torque limits').click();
  await lin.getByText('Wrist joint stays under 4.2 Nm.').click();
  await lin.keyboard.press('End');
  await lin.keyboard.insertText(' Checked by Lin.');
  await expect(ada.getByText('Checked by Lin.')).toBeVisible({ timeout: 20_000 });
  expect(stored('Checked by Lin.')).toBe(false);

  // Settings → Security lists her browser, with its safety code.
  await ada.keyboard.press('Control+,');
  await ada.getByRole('tab', { name: 'Security' }).click();
  const security = ada.getByTestId('security-settings');
  await expect(security.getByTestId('security-device')).toHaveCount(1);
  await expect(security.getByTestId('security-safety-code')).not.toBeEmpty();
  await shot(ada, 'encrypted-2-security');
  await ada.keyboard.press('Escape');

  // After a reload it opens again (from the server, under her kept device).
  await ada.reload();
  await vault(ada).getByText('Gripper torque limits').click();
  await expect(ada.getByText('Checked by Lin.')).toBeVisible({ timeout: 20_000 });
  expect(errors).toEqual([]);
});
