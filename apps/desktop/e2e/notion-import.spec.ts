import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { ElectronApplication } from '@playwright/test';
import { fakeNotionAnswer } from '@workspace/importers/notion-api/fixture';
import { cell, header, table, titles } from './db';
import { editor, expect, launchApp, test } from './helpers';

/**
 * Import from Notion, connected, against a small fake of Notion's API (the fixture: the
 * owner's study Dashboard with Courses and Exams).
 */

let server: Server;
let base: string;
const asked: { path: string; auth: string | undefined }[] = [];
test.beforeAll(async () => {
  server = createServer((req, res) => {
    asked.push({ path: req.url ?? '', auth: req.headers.authorization });
    const answer = fakeNotionAnswer(req.url ?? '', { base });
    if (answer.bytes) {
      res.writeHead(answer.status, { 'content-type': 'image/jpeg' });
      res.end(Buffer.from(answer.bytes));
      return;
    }
    res.writeHead(answer.status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(answer.json));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
test.afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));

let apps: ElectronApplication[] = [];
test.afterEach(async () => {
  await Promise.all(apps.map((app) => app.close().catch(() => {})));
  apps = [];
});

const TOKEN = `ntn_${'a1'.repeat(24)}`;

test('a Notion workspace comes across: the Dashboard, its databases, rows and people', async ({
  dataDir,
}) => {
  const { app, window } = await launchApp(dataDir, { WORKSPACE_NOTION_API_BASE: base });
  apps.push(app);

  await window.getByTestId('import-notion').click();
  const dialog = window.getByTestId('notion-import');
  const secret = dialog.getByLabel('Notion integration secret');
  // Something that isn't a token is turned away before Notion is asked.
  await secret.fill('hello');
  await dialog.getByTestId('notion-import-go').click();
  await expect(dialog.getByTestId('notion-import-error')).toContainText("doesn't look like");

  // Check: what the integration can see.
  await secret.fill(TOKEN);
  await expect(dialog.getByTestId('notion-import-go')).toHaveText('Check');
  await dialog.getByTestId('notion-import-go').click();
  await expect(dialog.getByTestId('notion-import-found')).toHaveText(
    'In “Study”: 2 pages and 2 databases.',
  );
  await dialog.getByTestId('notion-import-go').click();
  await expect(dialog).toBeHidden();

  const report = window.getByTestId('import-report');
  await expect(report.getByTestId('import-counts')).toHaveText(
    '2 pages, 2 databases with 3 rows, and 1 file.',
    { timeout: 30_000 },
  );
  await expect(report.getByTestId('import-warnings')).toContainText('“Dashboard” had buttons');
  await expect(report.getByTestId('import-warnings')).toContainText('“Weird” in “Courses”');
  await report.getByRole('button', { name: 'Done' }).click();
  // Only Notion's API was given the token, the way Notion asks for it.
  expect(
    asked.filter((a) => !a.path.startsWith('/files/')).every((a) => a.auth === `Bearer ${TOKEN}`),
  ).toBe(true);
  expect(asked.filter((a) => a.path.startsWith('/files/')).every((a) => !a.auth)).toBe(true);

  // The import's page links to what came across at the top.
  await expect(window.getByLabel('Page title')).toHaveValue('Notion');
  await expect(editor(window).getByTestId('page-link')).toHaveText(['📕Dashboard', 'Exams']);
  await editor(window).getByTestId('page-link').first().click();

  // The Dashboard: its cover, columns, the button's note, the gallery's rows.
  await expect(window.getByLabel('Page title')).toHaveValue('Dashboard');
  await expect(window.getByTestId('page-cover')).toBeVisible();
  const page = editor(window);
  await expect(page.locator('[data-type="column-list"]').first()).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Quick Adds' })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Navigation' })).toBeVisible();
  await expect(page).toContainText('A Notion button was here');
  const linked = window.getByTestId('linked-database-block');
  await expect(linked.getByTestId('row-title')).toHaveText(['Robotics', 'Vision']);

  // Courses: its properties, values, formula and rollup.
  await expect(page.getByTestId('page-link')).toHaveText(['🎓Courses', 'Notes']);
  await page.getByTestId('page-link').first().click();
  await expect(table(window)).toBeVisible();
  await expect(titles(window)).toHaveText(['Robotics', 'Vision']);
  for (const name of ['Year', 'Status', 'Credits', 'Double', 'Teacher', 'Exams', 'Exam count'])
    await expect(header(window, name)).toBeVisible();
  await expect(await cell(window, 'Robotics', 'Status')).toHaveText('Ongoing');
  await expect(await cell(window, 'Vision', 'Year')).toHaveText('2nd');
  await expect(await cell(window, 'Robotics', 'Double')).toHaveText('8');
  await expect(await cell(window, 'Robotics', 'Teacher')).toContainText('Alice');
  await expect(await cell(window, 'Robotics', 'Exams')).toContainText('Midterm');
  await expect(await cell(window, 'Robotics', 'Exam count')).toHaveText('1');
});

test('when Notion can’t be reached, the dialog says so and nothing is imported', async ({
  dataDir,
}) => {
  // Nothing answers here: Notion can't be reached.
  const { app, window } = await launchApp(dataDir, {
    WORKSPACE_NOTION_API_BASE: 'http://127.0.0.1:9',
  });
  apps.push(app);
  await window.getByTestId('import-notion').click();
  const dialog = window.getByTestId('notion-import');
  await dialog.getByLabel('Notion integration secret').fill(TOKEN);
  await dialog.getByTestId('notion-import-go').click();
  await expect(dialog.getByTestId('notion-import-error')).toContainText("Couldn't reach Notion", {
    timeout: 30_000,
  });
  await expect(dialog.getByTestId('notion-import-go')).toHaveText('Check');
});
