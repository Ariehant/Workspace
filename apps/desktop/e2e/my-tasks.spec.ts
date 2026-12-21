/**
 * My tasks (rows assigned to you, from every database), Search in this page (Ctrl+Shift+F)
 * and acting on several pages at once (sidebar multi-select, the trash's).
 */
import type { Page } from '@playwright/test';
import { addProperty, addRow, cell, newDatabase, popover } from './db';
import { editor, expect, sidebarTitles, test, waitForIndexed } from './helpers';

async function newPage(window: Page, title: string, text?: string) {
  await window.getByRole('button', { name: 'New page' }).click();
  await window.getByLabel('Page title').fill(title);
  await window.getByLabel('Page title').press('Enter');
  await expect(editor(window)).toBeFocused();
  if (text) await window.keyboard.type(text);
}

async function subPage(window: Page, parent: string, title: string, text: string) {
  const row = window.getByRole('treeitem').filter({ hasText: parent }).first();
  await row.hover();
  await row.getByRole('button', { name: 'Add a page inside' }).click();
  await window.getByLabel('Page title').fill(title);
  await window.getByLabel('Page title').press('Enter');
  await window.keyboard.type(text);
}

const sidebarRow = (window: Page, title: string) =>
  window
    .getByRole('navigation', { name: 'Sidebar' })
    .getByTestId('sidebar-row')
    .filter({ hasText: title })
    .first();

test('my tasks: rows assigned to you in any database, done ones behind a toggle', async ({
  launch,
}, testInfo) => {
  const { window } = await launch();
  await newDatabase(window, 'Sprint');
  await addRow(window, 'Wire harness');
  await addRow(window, 'Calibrate');
  await addProperty(window, 'Person', 'Owner');
  await addProperty(window, 'Checkbox', 'Done');
  // Assigned to me (the only person here).
  await (await cell(window, 'Wire harness', 'Owner')).click();
  await popover(window).getByRole('button').first().click();
  await window.keyboard.press('Escape');
  await (await cell(window, 'Calibrate', 'Owner')).click();
  await popover(window).getByRole('button').first().click();
  await window.keyboard.press('Escape');

  const sidebar = window.getByRole('navigation', { name: 'Sidebar' });
  const button = sidebar.getByRole('button', { name: 'My tasks' });
  await button.click();
  const view = window.getByTestId('my-tasks');
  await expect(button).toHaveAttribute('aria-current', 'page');
  const tasks = view.getByTestId('my-task');
  await expect(tasks).toHaveCount(2, { timeout: 15_000 });
  await expect(tasks.first()).toContainText('Sprint');
  await expect(view.getByTestId('my-tasks-group')).toHaveText([/^No date 2/]);
  if (process.env.WORKSPACE_SHOTS) {
    await window.screenshot({ path: testInfo.outputPath('my-tasks.png') });
  }

  // Done: hidden unless asked for.
  await tasks.filter({ hasText: 'Calibrate' }).click();
  await expect(window.getByTestId('row-page').getByLabel('Page title')).toHaveValue('Calibrate');
  await window.keyboard.press('Escape');
  await sidebarRow(window, 'Sprint').click();
  await (await cell(window, 'Calibrate', 'Done')).getByRole('checkbox').click();
  await button.click();
  await expect(tasks).toHaveCount(1, { timeout: 15_000 });
  await expect(tasks).toContainText('Wire harness');
  await view.getByTestId('my-tasks-show-done').check();
  await expect(tasks).toHaveCount(2);
});

test('search in this page: only it and what is inside it', async ({ launch }) => {
  const { window } = await launch();
  await newPage(window, 'Robot', 'Main torque budget');
  await subPage(window, 'Robot', 'Arm', 'Torque of the elbow');
  await newPage(window, 'Notes', 'Torque wrench to buy');
  await waitForIndexed(window, 'wrench');
  await waitForIndexed(window, 'elbow');

  await sidebarRow(window, 'Robot').click();
  await window.getByRole('button', { name: 'Page options' }).click();
  await window.getByTestId('page-menu-search-in').click();
  const find = window.getByTestId('quick-find');
  await expect(find.getByTestId('quick-find-under')).toHaveText(/In: Robot and sub-pages/);
  await find.getByLabel('Search pages').fill('torque');
  const results = find.getByTestId('quick-find-result');
  await expect(results).toHaveCount(2);
  await expect(results.filter({ hasText: 'Notes' })).toHaveCount(0);
  // Everywhere again.
  await find.getByRole('button', { name: 'Search everywhere' }).click();
  await expect(results).toHaveCount(3);
  await window.keyboard.press('Escape');

  // Ctrl+Shift+F from the page.
  await sidebarRow(window, 'Arm').click();
  await window.keyboard.press('Control+Shift+F');
  await expect(find.getByTestId('quick-find-under')).toHaveText(/In: Arm and sub-pages/);
  await find.getByLabel('Search pages').fill('torque');
  await expect(results).toHaveCount(1);
  await expect(results).toContainText('Arm');
});

test('several pages at once: pick, move, trash, then restore from the trash', async ({
  launch,
}) => {
  const { window } = await launch();
  await newPage(window, 'Archive');
  await newPage(window, 'Draft one');
  await newPage(window, 'Draft two');
  await newPage(window, 'Draft three');

  // Shift+click picks, Shift+click again picks the range; Esc lets go.
  await sidebarRow(window, 'Draft one').click({ modifiers: ['Shift'] });
  await sidebarRow(window, 'Draft three').click({ modifiers: ['Shift'] });
  const bar = window.getByTestId('bulk-bar');
  await expect(bar.getByTestId('bulk-count')).toHaveText('3 selected');
  await window.keyboard.press('Escape');
  await expect(bar).toBeHidden();

  // With nothing picked, Ctrl+click still opens a page in a new tab.
  await sidebarRow(window, 'Archive').click({ modifiers: ['Control'] });
  await expect(bar).toBeHidden();
  await expect(
    window.getByTestId('tab-bar').getByTestId('tab-title').filter({ hasText: 'Archive' }),
  ).toHaveCount(1);

  // Move two into Archive (once picking, Ctrl+click adds one).
  await sidebarRow(window, 'Draft one').click({ modifiers: ['Shift'] });
  await sidebarRow(window, 'Draft two').click({ modifiers: ['Control'] });
  await expect(bar.getByTestId('bulk-count')).toHaveText('2 selected');
  await bar.getByRole('button', { name: 'Move' }).click();
  const move = window.getByTestId('move-dialog');
  await move.getByPlaceholder('Move page to…').fill('Archive');
  await move.getByText('Archive', { exact: true }).click();
  const archive = window.getByRole('treeitem').filter({ hasText: 'Archive' }).first();
  await expect(archive.getByRole('treeitem')).toHaveCount(2);

  // Trash two at once, then restore both from the trash.
  await sidebarRow(window, 'Archive').click({ modifiers: ['Shift'] });
  await sidebarRow(window, 'Draft three').click({ modifiers: ['Control'] });
  await bar.getByRole('button', { name: 'Trash' }).click();
  await expect(sidebarTitles(window)).not.toContainText(['Archive']);
  await expect(sidebarTitles(window)).not.toContainText(['Draft three']);

  await window.getByRole('button', { name: 'Trash', exact: true }).click();
  const trash = window.getByTestId('trash');
  const picks = trash.getByTestId('trash-pick');
  await expect(trash.getByTestId('trash-item')).toHaveCount(2);
  await picks.nth(0).check();
  await picks.nth(1).check();
  await trash.getByTestId('trash-bulk').getByRole('button', { name: 'Restore' }).click();
  await expect(trash.getByTestId('trash-item')).toHaveCount(0);
  await window.keyboard.press('Escape');
  await expect(sidebarRow(window, 'Archive')).toBeVisible();
  await expect(sidebarRow(window, 'Draft three')).toBeVisible();
});
