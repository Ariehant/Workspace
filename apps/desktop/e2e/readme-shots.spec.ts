/**
 * The README's screenshots: a workspace made from the built-in templates and a page of
 * rich content, in the light and dark themes; then the newer features in use: an AI app on
 * this computer writing a page through the bridge, linked files (granted here or not), a
 * webhook that came with a page, held; and a Notion workspace moved across. Skipped unless
 * asked for:
 *
 *   README_SHOTS=../../docs/images xvfb-run -a npx playwright test e2e/readme-shots.spec.ts
 */
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import type { Page } from '@playwright/test';
import { fakeNotionAnswer } from '@workspace/importers/notion-api/fixture';
import { editor, expect, importFrom, launchApp, openNotionConnect, test } from './helpers';

const out = process.env.README_SHOTS ? resolve(process.env.README_SHOTS) : null;

const ROVER = `## Goals

Pick up parts from a **moving conveyor** at 30 per minute, with a reach of *60 cm* and a payload of 2 kg. See the [calibration notes](https://example.com/calibration).

- [x] Inverse kinematics solver
- [x] Gripper force control
- [ ] Vision-guided picking

## Architecture

\`\`\`mermaid
flowchart LR
  camera[Camera] --> vision[Vision]
  vision --> planner[Planner]
  planner --> ik[IK solver]
  ik --> servos[Servos]
\`\`\`

## Joint limits

| Joint | Range | Max speed |
| --- | --- | --- |
| Shoulder | ±170° | 180°/s |
| Elbow | ±135° | 225°/s |
| Wrist | ±360° | 360°/s |

\`\`\`python
def reach(l1: float, l2: float, theta: float) -> float:
    return (l1**2 + l2**2 + 2 * l1 * l2 * cos(theta)) ** 0.5
\`\`\`
`;

test.skip(!out, 'Only when making the README screenshots (README_SHOTS=<dir>)');

async function shot(window: Page, name: string) {
  await window.waitForTimeout(600);
  await window.screenshot({ path: `${out}/${name}.png` });
}

const open = (window: Page, title: string) =>
  window
    .getByTestId('sidebar-page-title')
    .filter({ hasText: new RegExp(`^${title}$`) })
    .click();

test('README screenshots', async ({ launch }) => {
  test.setTimeout(180_000);
  const { app, window } = await launch();
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.setSize(1440, 900));

  // A workspace from the templates gallery.
  for (const [category, name] of [
    ['Robotics lab', 'Experiment log'],
    ['Personal', 'Habit tracker'],
    ['Personal', 'Reading list'],
    ['Projects', 'Content calendar'],
    ['Projects', 'Tasks and projects'],
  ] as const) {
    await window.getByRole('button', { name: 'Templates', exact: true }).click();
    const gallery = window.getByTestId('templates-dialog');
    await gallery.getByRole('tab', { name: category }).click();
    await gallery.getByTestId('template-item').filter({ hasText: name }).click();
    await gallery.getByRole('button', { name: 'Use template' }).click();
    await expect(gallery).toHaveCount(0);
  }

  // A page of rich content, pasted as Markdown.
  await window.getByRole('button', { name: 'New page', exact: true }).click();
  await window.getByLabel('Page title').fill('Rover arm');
  await window.getByLabel('Page title').press('Enter');
  await expect(editor(window).first()).toBeFocused();
  await app.evaluate(({ clipboard }, text) => clipboard.writeText(text), ROVER);
  await window.keyboard.press('Control+V');
  await expect(window.getByTestId('mermaid-diagram')).toBeVisible({ timeout: 15_000 });
  await window
    .getByRole('group', { name: 'Diagram view' })
    .getByRole('button', { name: 'Preview' })
    .click();
  await window.getByLabel('Page title').hover();
  await window.getByRole('button', { name: 'Add icon' }).click();
  const icon = window.getByRole('button', { name: 'Change page icon' });
  await icon.click();
  await window.getByTestId('icon-picker').getByLabel('Search emoji').fill('robot');
  await window
    .getByTestId('icon-picker')
    .getByRole('button', { name: 'robot', exact: true })
    .click();
  await window.mouse.click(1300, 860);
  await shot(window, 'editor');

  // The slash menu, in the empty paragraph that ends the page (after the code block: Ctrl+End
  // would put the cursor in the code).
  await editor(window).first().locator('> p:last-child').click();
  await window.keyboard.type('/');
  await expect(window.getByTestId('slash-menu')).toBeVisible();
  await shot(window, 'slash-menu');
  await window.keyboard.press('Escape');
  await window.keyboard.press('Backspace');

  // Database views.
  const views: [string, string, string][] = [
    ['Reading list', 'By status', 'board'],
    ['Tasks and projects', 'Timeline', 'timeline'],
    ['Habit tracker', 'Calendar', 'calendar'],
  ];
  for (const [page, view, name] of views) {
    await open(window, page);
    await window.getByRole('tab', { name: view }).first().click();
    if (name === 'timeline') {
      await window.locator('select').filter({ hasText: 'Week' }).first().selectOption('month');
    }
    await shot(window, name);
  }

  // Phase 8: tabs, quick find's filters, bulk edit, a row page's layout, a Word document.
  await window.getByRole('button', { name: 'New page', exact: true }).click();
  await window.getByLabel('Page title').fill('Gripper test plan');
  await window.getByLabel('Page title').press('Enter');
  await expect(editor(window).first()).toBeFocused();
  await window.keyboard.type('Each finger material is tested the same way.');
  await window.keyboard.press('Enter');
  await window.keyboard.type('/tabs');
  await window.keyboard.press('Enter');
  const tabs = editor(window).first().locator('.ws-tabs');
  await window.keyboard.type('Load cell under the fingertip, 10 grasps per material.');
  await window.keyboard.press('Enter');
  await window.keyboard.type('[] Calibrate the load cell');
  await window.keyboard.press('Enter');
  await window.keyboard.type('Clamp the sample');
  // Clicking the open tab renames it.
  const rename = async (i: number, name: string) => {
    await tabs.getByRole('tab').nth(i).click();
    await tabs.getByLabel('Tab name').fill(name);
    await tabs.getByLabel('Tab name').press('Enter');
  };
  await rename(0, 'Setup');
  await tabs.getByRole('tab').nth(1).click();
  await window.keyboard.type('Silicone held 4.2 N before slipping.');
  await rename(1, 'Results');
  await tabs.getByRole('button', { name: 'Add tab' }).click();
  await window.keyboard.type('Try a softer silicone next.');
  await rename(2, 'Notes');
  await tabs.getByRole('tab', { name: 'Setup' }).click();
  await window.mouse.click(1300, 860);
  await shot(window, 'tabs');

  await window.keyboard.press('Control+k');
  const find = window.getByTestId('quick-find');
  await find.getByLabel('Search pages').fill('grip');
  await find.getByRole('button', { name: 'Edited: Any time' }).click();
  await window.getByRole('menuitemradio', { name: 'Past 7 days' }).click();
  await find.getByRole('button', { name: 'Sort: Best match' }).click();
  await window.getByRole('menuitemradio', { name: 'Last edited' }).click();
  await expect(find.getByTestId('quick-find-result').first()).toBeVisible({ timeout: 15_000 });
  await shot(window, 'quick-find');
  await window.keyboard.press('Escape');

  await window.keyboard.press('Control+k');
  await find.getByLabel('Search pages').fill('Tasks');
  await find
    .getByTestId('quick-find-result')
    .filter({ has: window.getByText('Tasks', { exact: true }) })
    .first()
    .click();
  const grid = window.getByTestId('table-view').first();
  for (const [i, shift] of [
    [0, false],
    [2, true],
  ] as const) {
    const taskRow = grid.getByTestId('table-row').nth(i);
    await taskRow.hover();
    await taskRow.getByTestId('row-check').click({ modifiers: shift ? ['Shift'] : [] });
  }
  await expect(window.getByTestId('bulk-count')).toHaveText('3 selected');
  await shot(window, 'bulk-edit');
  await window.keyboard.press('Escape');

  await window.keyboard.press('Control+k');
  await find.getByLabel('Search pages').fill('Gripper v2');
  await find
    .getByTestId('quick-find-result')
    .filter({ has: window.getByText('Gripper v2', { exact: true }) })
    .first()
    .click();
  const row = window.getByTestId('row-page');
  await row.getByRole('button', { name: 'Customize layout' }).click();
  const layout = window.getByTestId('layout-dialog');
  for (const name of ['Status', 'Start', 'End']) {
    await layout
      .getByRole('group', { name: /Pinned under the title/ })
      .getByLabel(name)
      .check();
  }
  await layout
    .getByRole('group', { name: 'Relations as sections of the page' })
    .getByLabel('Tasks')
    .check();
  await layout.getByTestId('layout-save').click();
  await expect(row.getByTestId('relation-section-page')).toHaveCount(3);
  await window.mouse.click(1300, 860);
  await shot(window, 'row-layout');

  const docx = fileURLToPath(
    new URL('../../../packages/importers/fixtures/docx/libreoffice.docx', import.meta.url),
  );
  await app.evaluate(({ dialog }, path) => {
    dialog.showOpenDialog = (async () => ({ canceled: false, filePaths: [path] })) as never;
  }, docx);
  await importFrom(window, 'word');
  await window.getByTestId('import-report').getByRole('button', { name: 'Done' }).click();
  await expect(window.getByLabel('Page title')).toHaveValue('Gripper design review');
  await window.mouse.click(1300, 860);
  await shot(window, 'word-import');

  // The dark theme.
  await window.getByRole('button', { name: 'Appearance' }).click();
  await window.getByRole('menuitemradio', { name: 'Dark' }).click();
  await window.keyboard.press('Escape');
  await open(window, 'Rover arm');
  await shot(window, 'dark');
});

/** Paste blocks as another person's page would hold them (HTML on the clipboard). */
async function pasteHtml(window: Page, html: string) {
  await editor(window)
    .first()
    .evaluate((el, html) => {
      const data = new DataTransfer();
      data.setData('text/plain', '');
      data.setData('text/html', html);
      el.dispatchEvent(
        new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }),
      );
    }, html);
}

async function newPage(window: Page, title: string) {
  await window.getByRole('button', { name: 'New page', exact: true }).click();
  await window.getByLabel('Page title').fill(title);
  await window.getByLabel('Page title').press('Enter');
  await expect(editor(window).first()).toBeFocused();
}

/** A bench sketch for the linked-files page: a two-link arm over a grid, drawn here. */
async function sketch(window: Page): Promise<Buffer> {
  const data = await window.evaluate(() => {
    const c = document.createElement('canvas');
    c.width = 720;
    c.height = 405;
    const g = c.getContext('2d')!;
    g.fillStyle = '#f7f6f3';
    g.fillRect(0, 0, c.width, c.height);
    g.strokeStyle = '#e3e1dc';
    for (let x = 0; x < c.width; x += 36) g.strokeRect(x, 0, 36, c.height);
    g.lineCap = 'round';
    g.strokeStyle = '#37352f';
    g.lineWidth = 18;
    g.beginPath();
    g.moveTo(180, 330);
    g.lineTo(330, 170);
    g.lineTo(520, 210);
    g.stroke();
    g.fillStyle = '#2383e2';
    for (const [x, y] of [
      [180, 330],
      [330, 170],
      [520, 210],
    ] as const) {
      g.beginPath();
      g.arc(x, y, 16, 0, Math.PI * 2);
      g.fill();
    }
    g.fillStyle = '#37352f';
    g.fillRect(120, 330, 120, 30);
    g.font = '22px sans-serif';
    g.fillText('Bench setup, rev. C', 24, 40);
    return c.toDataURL('image/png').split(',')[1]!;
  });
  return Buffer.from(data, 'base64');
}

test('README screenshots: Connect AI, linked files, held webhooks', async ({ launch, dataDir }) => {
  test.setTimeout(180_000);
  const { app, window } = await launch();
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.setSize(1440, 900));
  const files = realpathSync(mkdtempSync(join(tmpdir(), 'workspace-shots-')));
  try {
    // Settings → Connect AI: allowed, Claude Desktop set up to read and edit.
    await window.keyboard.press('Control+,');
    await window.getByRole('tab', { name: 'Connect AI' }).click();
    const panel = window.getByTestId('local-agents');
    await panel.getByTestId('local-agents-enabled').check();
    await panel.getByTestId('local-agents-access').selectOption('write');
    await panel.getByTestId('local-agents-add').click();
    await expect(panel.getByTestId('local-agents-client')).toHaveCount(1);
    await shot(window, 'ai-apps-local');

    // The app, started from that config as Claude Desktop would, writes a page.
    const text = (await panel.getByTestId('local-agents-config').textContent()) ?? '{}';
    const server = (
      JSON.parse(text) as {
        mcpServers: { workspace: { command: string; args: string[]; env: Record<string, string> } };
      }
    ).mcpServers.workspace;
    const client = new Client({ name: 'claude-desktop', version: '1' });
    await client.connect(
      new StdioClientTransport({
        command: server.command,
        args: server.args,
        env: {
          ...server.env,
          WORKSPACE_HUB_DIR: join(dataDir, 'hub'),
          PATH: process.env.PATH ?? '',
        },
        stderr: 'pipe',
      }),
    );
    try {
      const found = (await client.callTool({ name: 'search', arguments: { query: 'Getting' } }))
        .structuredContent as { results: { id: string }[] };
      const made = await client.callTool({
        name: 'create_page',
        arguments: {
          parent_id: found.results[0]!.id,
          parent_type: 'page',
          title: 'Gripper bench results',
          content: [
            'Summary of this week’s grasp tests, written from the bench log.',
            '',
            '## Results',
            '',
            '| Material | Grasps | Slip force | Notes |',
            '| --- | --- | --- | --- |',
            '| Silicone 30A | 10 | 4.2 N | Best grip, some wear |',
            '| TPU 95A | 10 | 2.9 N | Slips on glossy parts |',
            '| Foam tape | 10 | 3.6 N | Peels after 6 grasps |',
            '',
            '## Next steps',
            '',
            '- [ ] Order softer silicone (20A)',
            '- [ ] Repeat with the 2 kg payload',
            '- [x] Calibrate the load cell',
          ].join('\n'),
        },
      });
      expect(made.isError).toBeFalsy();
    } finally {
      await client.close();
    }
    await window.keyboard.press('Escape');
    await expect(window.getByTestId('settings-window')).toHaveCount(0);
    // A sub-page of Getting started: quick find has it as soon as the window does.
    await window.keyboard.press('Control+k');
    await window.getByLabel('Search pages').fill('Gripper bench');
    const result = window.getByTestId('quick-find-result').first();
    await expect(result).toContainText('Gripper bench results', { timeout: 15_000 });
    await result.click();
    await expect(editor(window).first().locator('table')).toBeVisible();
    await window.mouse.click(1300, 860);
    await shot(window, 'ai-agent-local');

    // Linked files: "Projects" is a folder on this computer. A shared page points at files in
    // it, and at one elsewhere that wasn't given here.
    const work = join(files, 'arm-v3');
    mkdirSync(work);
    writeFileSync(join(work, 'bench-setup.png'), await sketch(window));
    writeFileSync(join(work, 'gripper-v3.step'), 'ISO-10303-21;');
    writeFileSync(join(work, 'firmware-notes.pdf'), '%PDF-1.4\n%%EOF\n');
    await app.evaluate(({ dialog }, path) => {
      dialog.showOpenDialog = (async () => ({ canceled: false, filePaths: [path] })) as never;
    }, work);
    await window.keyboard.press('Control+,');
    await window
      .getByTestId('settings-window')
      .getByRole('tab', { name: 'Linked folders' })
      .click();
    const folders = window.getByTestId('linked-folders');
    await folders.getByLabel('Folder name').fill('Projects');
    await folders.getByRole('button', { name: 'Add and choose the folder…' }).click();
    await expect(folders.getByTestId('linked-folder-path')).toHaveText(work);
    await window.keyboard.press('Escape');

    await newPage(window, 'Arm v3 build files');
    await window.keyboard.type(
      'The CAD, the bench photo and the firmware notes stay in the project folder.',
    );
    await window.keyboard.press('Enter');
    const linked = (folder: string | null, path: string, name: string) =>
      `<div data-type="linkedFile"${folder ? ` data-folder="${folder}"` : ''} data-path="${path}" data-name="${name}"></div>`;
    await pasteHtml(
      window,
      [
        linked('Projects', 'gripper-v3.step', 'gripper-v3.step'),
        linked(null, '/home/someone/Downloads/supplier-quote.pdf', 'supplier-quote.pdf'),
        linked('Projects', 'firmware-notes.pdf', 'firmware-notes.pdf'),
        linked('Projects', 'bench-setup.png', 'bench-setup.png'),
      ].join(''),
    );
    const cards = window.getByTestId('linked-file');
    await expect(cards).toHaveCount(4);
    await expect(cards.nth(0)).toHaveAttribute('data-state', 'found');
    await expect(cards.nth(1)).toHaveAttribute('data-state', 'notGranted');
    await expect(cards.nth(3)).toHaveAttribute('data-state', 'found');
    await expect(window.locator('img.ws-linked-file-preview')).toHaveCount(1);
    await window.mouse.click(1300, 860);
    await shot(window, 'linked-files');

    // A button that came with someone's page: its webhook is held on this computer.
    await newPage(window, 'Lab requests');
    await window.keyboard.type('Press to send the parts list to the purchasing system.');
    await window.keyboard.press('Enter');
    const steps = JSON.stringify([
      { kind: 'webhook', url: 'https://hooks.example.org/purchasing/new', headers: {} },
    ]).replace(/"/g, '&quot;');
    await pasteHtml(
      window,
      `<div data-type="button" data-label="Send parts list" data-color="blue" data-steps="${steps}"></div>`,
    );
    const button = window.getByTestId('button-block');
    await expect(button).toHaveCount(1);
    await button.hover();
    await button.getByRole('button', { name: 'Edit button' }).click();
    await expect(window.getByTestId('webhook-held')).toBeVisible();
    await shot(window, 'webhook-held');
    await window.keyboard.press('Escape');
  } finally {
    rmSync(files, { recursive: true, force: true });
  }
});

/** A cover for the Notion shots: a soft gradient with a few shapes, drawn here. */
async function cover(window: Page, from: string, to: string): Promise<Buffer> {
  const data = await window.evaluate(
    ([a, b]) => {
      const c = document.createElement('canvas');
      c.width = 960;
      c.height = 400;
      const g = c.getContext('2d')!;
      const fill = g.createLinearGradient(0, 0, c.width, c.height);
      fill.addColorStop(0, a!);
      fill.addColorStop(1, b!);
      g.fillStyle = fill;
      g.fillRect(0, 0, c.width, c.height);
      g.fillStyle = 'rgba(255,255,255,0.18)';
      for (const [x, y, r] of [
        [180, 120, 90],
        [620, 280, 140],
        [860, 90, 60],
      ] as const) {
        g.beginPath();
        g.arc(x, y, r, 0, Math.PI * 2);
        g.fill();
      }
      return c.toDataURL('image/png').split(',')[1]!;
    },
    [from, to],
  );
  return Buffer.from(data, 'base64');
}

test('README screenshots: a Notion workspace moved across', async ({ dataDir }) => {
  test.setTimeout(120_000);
  let base = '';
  const pictures = new Map<string, Buffer>();
  const server = createServer((req, res) => {
    const path = req.url ?? '';
    const picture = [...pictures].find(([name]) => path.endsWith(name))?.[1];
    if (picture) {
      res.writeHead(200, { 'content-type': 'image/png' });
      res.end(picture);
      return;
    }
    const answer = fakeNotionAnswer(path, { base });
    res.writeHead(answer.status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(answer.json ?? {}));
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const { app, window } = await launchApp(dataDir, { WORKSPACE_NOTION_API_BASE: base });
  try {
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.setSize(1440, 900));
    pictures.set('desk.jpg', await cover(window, '#c9d6ff', '#e2e2e2'));
    pictures.set('robotics.jpg', await cover(window, '#f6d365', '#fda085'));
    pictures.set('party.png', await cover(window, '#a1c4fd', '#c2e9fb'));

    // The dialog, after Check.
    const dialog = await openNotionConnect(window);
    await dialog.getByLabel('Notion integration secret').fill(`ntn_${'a1'.repeat(24)}`);
    await dialog.getByTestId('notion-import-go').click();
    await expect(dialog.getByTestId('notion-import-found')).toBeVisible();
    await shot(window, 'notion-connect');
    await dialog.getByTestId('notion-import-go').click();

    // The report, then the Dashboard with its gallery of ongoing courses.
    const report = window.getByTestId('import-report');
    await expect(report.getByTestId('import-extras')).toBeVisible({ timeout: 30_000 });
    await shot(window, 'notion-report');
    await report.getByRole('button', { name: 'Done' }).click();
    await editor(window).getByTestId('page-link').first().click();
    await expect(window.getByLabel('Page title')).toHaveValue('Dashboard');
    const gallery = window.getByTestId('linked-database-block');
    await expect(gallery.getByTestId('card-cover')).toHaveCount(1);
    await window.mouse.click(1300, 860);
    await gallery.evaluate((el) => el.scrollIntoView({ block: 'end' }));
    await shot(window, 'notion-dashboard');

    // The report page kept under the import: what didn't come across, by kind.
    await window
      .getByTestId('sidebar-page-title')
      .filter({ hasText: /^Notion import report$/ })
      .click();
    await expect(window.getByLabel('Page title')).toHaveValue('Notion import report');
    await shot(window, 'notion-import-report');
  } finally {
    await app.close().catch(() => {});
    await new Promise<void>((done) => server.close(() => done()));
  }
});

test('README screenshots: My tasks, search in a page, several pages at once', async ({
  launch,
}) => {
  test.setTimeout(180_000);
  const { app, window } = await launch();
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.setSize(1440, 900));
  const { addProperty, addRow, cell, newDatabase, popover } = await import('./db');
  const day = (offset: number) => {
    const d = new Date();
    d.setDate(d.getDate() + offset);
    const pad = (n: number) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  };
  const tasks: [string, number | null][] = [
    ['Order spare servos', -2],
    ['Calibrate the elbow joint', 0],
    ['Wire the gripper', 3],
    ['Write the test plan', 12],
    ['Clean the lab bench', null],
  ];
  await newDatabase(window, 'Rover build');
  for (const [title] of tasks) await addRow(window, title);
  await addProperty(window, 'Person', 'Owner');
  await addProperty(window, 'Date', 'Due');
  await addProperty(window, 'Status', 'Status');
  for (const [title, offset] of tasks) {
    await (await cell(window, title, 'Owner')).click();
    await popover(window).getByRole('button').first().click();
    await window.keyboard.press('Escape');
    if (offset === null) continue;
    await (await cell(window, title, 'Due')).click();
    await popover(window).getByLabel('Start date').fill(day(offset));
    await window.keyboard.press('Escape');
  }
  await (await cell(window, 'Calibrate the elbow joint', 'Status')).click();
  await popover(window).getByTestId('option-choice').filter({ hasText: 'In progress' }).click();

  const sidebar = window.getByRole('navigation', { name: 'Sidebar' });
  await sidebar.getByRole('button', { name: 'My tasks' }).click();
  await expect(window.getByTestId('my-task')).toHaveCount(5, { timeout: 15_000 });
  await shot(window, 'my-tasks');

  // Search in a page: a page with sub-pages.
  await window.getByRole('button', { name: 'New page' }).click();
  await window.getByLabel('Page title').fill('Rover');
  await window.getByLabel('Page title').press('Enter');
  await window.keyboard.type('Drive train torque budget and wheel choice.');
  for (const [title, text] of [
    ['Drive train', 'Motor torque at stall, gear ratio 1:50.'],
    ['Arm', 'Elbow torque limit and gripper force.'],
  ]) {
    const row = window
      .getByTestId('sidebar-row')
      .filter({ has: window.getByTestId('sidebar-page-title').getByText('Rover', { exact: true }) })
      .first();
    await row.hover();
    await row.getByRole('button', { name: 'Add a page inside' }).click();
    await window.getByLabel('Page title').fill(title!);
    await window.getByLabel('Page title').press('Enter');
    await window.keyboard.type(text!);
  }
  await window.waitForTimeout(1500);
  await open(window, 'Rover');
  await window.keyboard.press('Control+Shift+F');
  await window.getByTestId('quick-find').getByLabel('Search pages').fill('torque');
  await expect(window.getByTestId('quick-find-result')).toHaveCount(3, { timeout: 10_000 });
  await shot(window, 'search-in-page');
  await window.keyboard.press('Escape');

  // Several pages picked in the sidebar.
  const row = (title: string) =>
    sidebar.getByTestId('sidebar-row').filter({ hasText: title }).first();
  await row('Drive train').click({ modifiers: ['Control'] });
  await row('Arm').click({ modifiers: ['Control'] });
  await expect(window.getByTestId('bulk-bar')).toBeVisible();
  await shot(window, 'bulk-pages');
});

test('README screenshots: one dashboard over tasks and issues, with a shared filter', async ({
  launch,
}) => {
  test.setTimeout(180_000);
  const { app, window } = await launch();
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.setSize(1440, 900));
  const { addProperty, addRow, cell, newDatabase, popover } = await import('./db');
  const assign = async (title: string) => {
    await (await cell(window, title, 'Assignee')).click();
    await popover(window).getByRole('button').first().click();
    await window.keyboard.press('Escape');
  };
  const tick = async (title: string) => {
    await (await cell(window, title, 'Done')).getByRole('checkbox').click();
  };
  await newDatabase(window, 'Issues');
  for (const title of ['Gripper slips under load', 'IMU drifts after an hour', 'Docs typo'])
    await addRow(window, title);
  await addProperty(window, 'Person', 'Assignee');
  await addProperty(window, 'Checkbox', 'Done');
  await assign('Gripper slips under load');
  await assign('IMU drifts after an hour');
  await newDatabase(window, 'Tasks');
  for (const title of [
    'Calibrate the elbow joint',
    'Wire the gripper',
    'Order spare servos',
    'Write the test plan',
  ])
    await addRow(window, title);
  await addProperty(window, 'Person', 'Assignee');
  await addProperty(window, 'Checkbox', 'Done');
  await addProperty(window, 'Select', 'Area');
  for (const [title, area] of [
    ['Calibrate the elbow joint', 'Arm'],
    ['Wire the gripper', 'Arm'],
    ['Order spare servos', 'Parts'],
    ['Write the test plan', 'Docs'],
  ] as const) {
    await (await cell(window, title, 'Area')).click();
    await popover(window).getByLabel('Search for an option').fill(area);
    await window.keyboard.press('Enter');
    await expect(popover(window)).toHaveCount(0);
  }
  for (const title of ['Calibrate the elbow joint', 'Wire the gripper', 'Order spare servos'])
    await assign(title);
  await tick('Order spare servos');
  await window.keyboard.press('Escape');

  const db = window.getByTestId('database-view');
  await db.getByRole('button', { name: 'Add a view' }).click();
  await window
    .getByTestId('add-view-menu')
    .getByRole('menuitem', { name: 'Dashboard', exact: true })
    .click();
  const dashboard = window.getByTestId('dashboard-view');
  await dashboard.getByRole('button', { name: 'Add a widget' }).click();
  await window.getByRole('menuitem', { name: /^Another database ›$/ }).press('ArrowRight');
  await window.getByRole('menuitem', { name: 'Issues', exact: true }).press('Enter');
  const shared = dashboard.getByTestId('dashboard-shared');
  for (const name of ['Assigned to me', 'Not done']) {
    await shared.getByTestId('dashboard-shared-add').click();
    await window.getByRole('menuitem', { name, exact: true }).click();
  }
  await expect(shared.getByTestId('dashboard-shared-chip')).toHaveCount(2);
  await window.mouse.click(1300, 860);
  await shot(window, 'dashboard-shared');
});
