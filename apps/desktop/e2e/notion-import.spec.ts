import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { ElectronApplication } from '@playwright/test';
import { fakeNotionAnswer } from '@workspace/importers/notion-api/fixture';
import { fakeTemplatesAnswer } from '@workspace/importers/notion-api/fixture-templates';
import { cell, header, table, titles } from './db';
import { editor, expect, launchApp, openNotionConnect, test } from './helpers';

/**
 * Import from Notion, connected, against a small fake of Notion's API (the fixture: the
 * owner's study Dashboard with Courses and Exams).
 */

let server: Server;
let base: string;
const asked: { path: string; auth: string | undefined }[] = [];
/** Which fake workspace answers: the study Dashboard, or Notion's gallery templates. */
let answerOf = fakeNotionAnswer;
test.beforeAll(async () => {
  server = createServer((req, res) => {
    asked.push({ path: req.url ?? '', auth: req.headers.authorization });
    const answer = answerOf(req.url ?? '', { base });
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
  answerOf = fakeNotionAnswer;
});

const TOKEN = `ntn_${'a1'.repeat(24)}`;

test('a Notion workspace comes across: the Dashboard, its databases, views, templates and people', async ({
  dataDir,
}) => {
  const { app, window } = await launchApp(dataDir, { WORKSPACE_NOTION_API_BASE: base });
  apps.push(app);

  const dialog = await openNotionConnect(window);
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
    '2 pages, 2 databases with 3 rows, and 3 files.',
    { timeout: 30_000 },
  );
  await expect(report.getByTestId('import-extras')).toHaveText(
    'Also 4 views, 1 template, 2 comment threads and 1 custom emoji.',
  );
  await expect(report.getByTestId('import-issues')).toContainText('“Dashboard” had buttons');
  await expect(report.getByTestId('import-issues')).toContainText('“Weird” in “Courses”');
  await expect(report.getByTestId('import-issues')).toContainText('map view “Map”');
  // By kind, each with the page it was on; and to download.
  await expect(
    report.locator('[data-testid="import-issue-group"][data-kind="template"]'),
  ).toContainText('Dashboard');
  await expect(report.getByTestId('import-report-download')).toBeVisible();
  await report.getByRole('button', { name: 'Done' }).click();
  // Kept: Import offers the last report again.
  await window.getByTestId('sidebar-import').click();
  await window.getByTestId('import-dialog').getByTestId('import-last-report').click();
  await expect(report.getByTestId('import-counts')).toHaveText(
    '2 pages, 2 databases with 3 rows, and 3 files.',
  );
  await report.getByRole('button', { name: 'Done' }).click();
  // Only Notion's API was given the token, the way Notion asks for it.
  expect(
    asked.filter((a) => !a.path.startsWith('/files/')).every((a) => a.auth === `Bearer ${TOKEN}`),
  ).toBe(true);
  expect(asked.filter((a) => a.path.startsWith('/files/')).every((a) => !a.auth)).toBe(true);

  // The import's page links to what came across at the top.
  await expect(window.getByLabel('Page title')).toHaveValue('Notion');
  // …and, last, the report of what didn't come across exactly.
  await expect(editor(window).getByTestId('page-link')).toHaveText([
    '📕Dashboard',
    'Exams',
    '📋Notion import report',
  ]);
  await editor(window).getByTestId('page-link').first().click();

  // The Dashboard: its cover, columns, the button's note, the gallery's rows.
  await expect(window.getByLabel('Page title')).toHaveValue('Dashboard');
  await expect(window.getByTestId('page-cover')).toBeVisible();
  const page = editor(window);
  await expect(page.locator('[data-type="column-list"]').first()).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Quick Adds' })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Navigation' })).toBeVisible();
  await expect(page).toContainText('A Notion button was here');
  // "Current Courses": Notion's gallery, only the ongoing courses, with their covers.
  const linked = window.getByTestId('linked-database-block');
  await expect(linked.getByRole('tab', { name: 'Current Courses' })).toBeVisible();
  const gallery = linked.getByTestId('gallery-view');
  await expect(gallery.getByTestId('card-title')).toHaveText(['Robotics']);
  await expect(gallery.getByTestId('card-cover')).toHaveCount(1);
  // Comments on the page, by their people (one who wasn't shared with the integration).
  await window.getByTestId('comments-button').click();
  const comments = window.getByTestId('comments-panel');
  await expect(comments.getByTestId('comment-thread')).toHaveCount(1);
  await expect(comments.getByTestId('comment-author')).toHaveText(['Alice', 'Someone in Notion']);
  await expect(comments.getByTestId('comment-mention')).toHaveText('@Alice');
  await window.getByTestId('comments-button').click();

  // Notes: the custom emoji and the synced block, shared with Robotics.
  await page.getByTestId('page-link').filter({ hasText: 'Notes' }).click();
  await expect(window.getByLabel('Page title')).toHaveValue('Notes');
  await expect(page.getByRole('img', { name: ':party:' })).toBeVisible();
  await expect(page.getByTestId('synced-block')).toContainText('Exam week: no new tasks');
  await window.getByRole('button', { name: 'Go back (Alt+←)' }).click();
  await expect(window.getByLabel('Page title')).toHaveValue('Dashboard');

  // Courses: its properties, values, formula and rollup.
  await expect(page.getByTestId('page-link')).toHaveText(['🎓Courses', 'Notes']);
  await page.getByTestId('page-link').first().click();
  // Notion's views: "All courses" first, sorted by credits, with only its columns.
  await expect(window.getByRole('tab', { name: 'All courses' })).toHaveAttribute(
    'aria-selected',
    'true',
  );
  for (const name of ['By status', 'Map'])
    await expect(window.getByRole('tab', { name })).toBeVisible();
  await expect(table(window)).toBeVisible();
  await expect(titles(window)).toHaveText(['Robotics', 'Vision']);
  await expect(table(window).getByTestId('column-header')).toHaveText(['Name', 'Status', 'Year']);
  // Its default template, from Notion's.
  await window.getByRole('button', { name: 'Choose a template' }).click();
  const templates = window.getByTestId('templates-menu');
  await expect(templates.getByTestId('template-item').first()).toContainText('New course');
  await expect(templates.getByTestId('template-item').first()).toContainText('Default');
  await window.keyboard.press('Escape');

  // The map view came across as a table with every column.
  await window.getByRole('tab', { name: 'Map' }).click();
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

test('Notion’s gallery templates, blank, come across and work', async ({ dataDir }) => {
  // About 110 requests, at Notion's pace (3 a second).
  test.setTimeout(180_000);
  answerOf = fakeTemplatesAnswer;
  const { app, window } = await launchApp(dataDir, { WORKSPACE_NOTION_API_BASE: base });
  apps.push(app);
  const dialog = await openNotionConnect(window);
  await dialog.getByLabel('Notion integration secret').fill(TOKEN);
  await dialog.getByTestId('notion-import-go').click();
  await expect(dialog.getByTestId('notion-import-found')).toContainText('In “Templates”');
  await dialog.getByTestId('notion-import-go').click();
  const report = window.getByTestId('import-report');
  await expect(report.getByTestId('import-counts')).toContainText('7 databases with 0 rows', {
    timeout: 120_000,
  });
  await expect(report.getByTestId('import-extras')).toHaveText('Also 27 views and 7 templates.');
  await report.getByRole('button', { name: 'Done' }).click();

  // Projects & Tasks: "My tasks" in place, and the databases.
  await editor(window).getByTestId('page-link').filter({ hasText: 'Projects & Tasks' }).click();
  await expect(window.getByLabel('Page title')).toHaveValue('Projects & Tasks');
  const page = editor(window);
  await expect(
    window.getByTestId('linked-database-block').getByRole('tab', { name: 'My tasks' }),
  ).toBeVisible();
  await page.getByTestId('page-link').filter({ hasText: 'Projects' }).click();
  await expect(window.getByLabel('Page title')).toHaveValue('Projects');
  // "All projects" shows the columns Notion's view does: Progress (a formula over the
  // project's tasks) among them, and it checks (not marked as an error).
  for (const name of ['Status', 'Progress']) await expect(header(window, name)).toBeVisible();
  await expect(table(window).getByLabel('Formula error')).toHaveCount(0);

  // "New" starts from Notion's default template, with its view of the project's tasks.
  await window.getByRole('button', { name: 'Choose a template' }).click();
  const templates = window.getByTestId('templates-menu');
  await expect(templates.getByTestId('template-item').first()).toContainText('New project');
  await expect(templates.getByTestId('template-item').first()).toContainText('Default');
  await templates.getByRole('button', { name: 'New project Default' }).click();
  const peek = window.getByTestId('row-peek');
  await expect(peek.getByLabel('Page title')).toHaveValue('New project');
  await expect(
    peek.getByTestId('linked-database-block').getByRole('tab', { name: 'Tasks' }),
  ).toBeVisible();
  await peek.getByLabel('Page title').fill('Gripper v2');
  await peek.getByRole('button', { name: 'Close' }).click();
  await expect(titles(window)).toHaveText(['Gripper v2']);
});

test('when Notion can’t be reached, the dialog says so and nothing is imported', async ({
  dataDir,
}) => {
  // Nothing answers here: Notion can't be reached.
  const { app, window } = await launchApp(dataDir, {
    WORKSPACE_NOTION_API_BASE: 'http://127.0.0.1:9',
  });
  apps.push(app);
  const dialog = await openNotionConnect(window);
  await dialog.getByLabel('Notion integration secret').fill(TOKEN);
  await dialog.getByTestId('notion-import-go').click();
  await expect(dialog.getByTestId('notion-import-error')).toContainText("Couldn't reach Notion", {
    timeout: 30_000,
  });
  await expect(dialog.getByTestId('notion-import-go')).toHaveText('Check');
});
