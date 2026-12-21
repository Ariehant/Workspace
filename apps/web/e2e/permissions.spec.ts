/**
 * Row and field rules, end to end in two browsers. Ada has a "Tasks" database with an
 * Owner (person) and a Cost column. Bob joins as a viewer. Ada sets Permissions: others see
 * only the rows they own, Cost is hidden. Bob sees his row only, without Cost; the other
 * row and every cost never reach his browser.
 */
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test, type Locator, type Page } from '@playwright/test';
import { startServer, type TestServer } from './server';

/** Set WORKSPACE_SHOTS=<dir> to save screenshots. */
const shotsDir = process.env.WORKSPACE_SHOTS;
let server: TestServer;

test.beforeAll(async () => {
  test.setTimeout(120_000);
  server = await startServer({ SIGNUP: 'invite' });
  if (shotsDir) mkdirSync(shotsDir, { recursive: true });
});
test.afterAll(async () => {
  await server?.stop();
});

async function shot(page: Page, name: string) {
  if (!shotsDir) return;
  await page.waitForTimeout(250);
  await page.screenshot({ path: join(shotsDir, `${name}.png`) });
}

const table = (page: Page) => page.getByTestId('table-view');
const sidebarTitles = (page: Page) => page.getByTestId('sidebar-page-title');

/** The cell of row `rowTitle` under column `column`. */
async function cell(page: Page, rowTitle: string, column: string): Promise<Locator> {
  const headers = await table(page).getByTestId('column-header').allInnerTexts();
  const index = headers.findIndex((h) => h.trim() === column);
  expect(index, `column ${column}`).toBeGreaterThanOrEqual(0);
  return table(page)
    .getByTestId('table-row')
    .filter({ has: page.getByTestId('row-title').getByText(rowTitle, { exact: true }) })
    .getByTestId('table-cell')
    .nth(index);
}

async function addRow(page: Page, title: string) {
  await table(page).getByTestId('table-new-row').last().click();
  await page.keyboard.type(title);
  await page.keyboard.press('Enter');
  await expect(table(page).getByTestId('row-title').getByText(title)).toBeVisible();
}

async function addProperty(page: Page, type: string, name: string) {
  await table(page).getByRole('button', { name: 'Add a property' }).click();
  await page.getByTestId('add-property-menu').getByRole('menuitem', { name: type }).click();
  const field = page.getByTestId('property-menu').getByLabel('Property name');
  await field.fill(name);
  await field.press('Enter');
}

async function setOwner(page: Page, row: string, person: string) {
  await (await cell(page, row, 'Owner')).click();
  await page.getByTestId('cell-popover').getByRole('button', { name: person, exact: true }).click();
  await page.keyboard.press('Escape');
  await expect(await cell(page, row, 'Owner')).toHaveText(new RegExp(`${person}$`));
}

test('a viewer sees only the rows assigned to them, without hidden fields', async ({ browser }) => {
  test.setTimeout(180_000);
  const ada = await browser.newPage();
  ada.on('pageerror', (error) => console.error(`[ada] ${error.stack ?? error}`));
  await ada.goto(server.base);
  await ada.getByLabel('Name').fill('Ada');
  await ada.getByLabel('Email').fill('ada@lab.io');
  await ada.getByLabel('Password').fill('correct horse battery');
  await ada.getByRole('button', { name: 'Create account' }).click();
  await ada.getByPlaceholder('New workspace name').fill('Robotics lab');
  await ada.getByRole('button', { name: 'Create' }).click();
  await expect(sidebarTitles(ada)).toHaveText(['Getting started']);

  // Bob joins as a viewer.
  await ada.getByRole('button', { name: 'Members', exact: true }).click();
  const members = ada.getByTestId('members-dialog');
  await members.getByLabel('Emails to invite').fill('bob@lab.io');
  await members.getByLabel('Invite as').selectOption('viewer');
  await members.getByRole('button', { name: 'Invite' }).click();
  const link = await members.getByLabel('Invite link for bob@lab.io').inputValue();
  await ada.keyboard.press('Escape');
  const bobContext = await browser.newContext();
  const bob = await bobContext.newPage();
  bob.on('pageerror', (error) => console.error(`[bob] ${error.stack ?? error}`));
  await bob.goto(link);
  await bob.getByLabel('Name').fill('Bob');
  await bob.getByLabel('Password').fill('another good password');
  await bob.getByRole('button', { name: 'Create account' }).click();
  await expect(bob.getByTestId('workspace-name')).toHaveText('Robotics lab');

  // Ada's Tasks: Bob's gearbox, her secret plan, each with a cost.
  await ada.getByRole('button', { name: 'Add a page to Robotics lab' }).click();
  await ada.getByLabel('Page title').fill('Tasks');
  await ada.getByTestId('get-started').getByRole('button', { name: 'Database' }).click();
  await expect(table(ada)).toBeVisible();
  await addRow(ada, 'Gearbox');
  await addRow(ada, 'Secret plan');
  await addProperty(ada, 'Person', 'Owner');
  await setOwner(ada, 'Gearbox', 'Bob');
  await setOwner(ada, 'Secret plan', 'Ada');
  await addProperty(ada, 'Number', 'Cost');
  for (const [row, cost] of [
    ['Gearbox', '4242'],
    ['Secret plan', '9999'],
  ] as const) {
    await (await cell(ada, row, 'Cost')).click();
    await ada.keyboard.type(cost);
    await ada.keyboard.press('Enter');
    await expect(await cell(ada, row, 'Cost')).toContainText(cost.slice(0, 1));
  }

  // Before rules, Bob sees both rows.
  await sidebarTitles(bob).filter({ hasText: 'Tasks' }).click();
  await expect(table(bob).getByTestId('row-title')).toHaveCount(2, { timeout: 15_000 });

  // Permissions: rows by Owner, Cost hidden.
  await ada.getByRole('button', { name: 'Database options' }).click();
  await ada.getByRole('menuitem', { name: 'Permissions…' }).click();
  const permissions = ada.getByTestId('permissions-dialog');
  await permissions.getByTestId('rows-Owner').check();
  await permissions.getByTestId('hidden-Cost').check();
  await shot(ada, 'permissions-1-dialog');
  await permissions.getByTestId('permissions-save').click();
  await expect(permissions).toHaveCount(0);
  await expect(ada.getByTestId('rules-summary')).toHaveText(
    'Others: Rows by Owner · 1 field hidden',
  );
  // Ada (she manages it) still sees everything.
  await expect(table(ada).getByTestId('row-title')).toHaveCount(2);

  // Bob: his row only, no Cost column, and nothing of the rest anywhere on the page.
  await expect(table(bob).getByTestId('row-title')).toHaveCount(1, { timeout: 15_000 });
  await expect(table(bob).getByTestId('row-title')).toHaveText(['Gearbox']);
  await expect(table(bob).getByTestId('column-header')).not.toContainText(['Cost']);
  await bob.reload();
  await expect(bob.getByTestId('restricted-banner')).toBeVisible({ timeout: 15_000 });
  await expect(table(bob).getByTestId('row-title')).toHaveText(['Gearbox']);
  const html = await bob.content();
  for (const secret of ['Secret plan', '9999', '4242']) expect(html).not.toContain(secret);
  await shot(bob, 'permissions-2-restricted');
  await bobContext.close();
});
