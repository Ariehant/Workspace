/**
 * Page tags, in the browser: Ada makes a tag from the sidebar's filter, puts it on a private
 * page and a teamspace's page from their ••• menus, and the filter shows just those; Private
 * and Shared filter too, the choice stays after a reload, and renaming or deleting the tag
 * shows everywhere at once.
 */
import { expect, test } from '@playwright/test';
import { startServer, type TestServer } from './server';

let server: TestServer;

test.beforeAll(async () => {
  test.setTimeout(120_000);
  server = await startServer({ SIGNUP: 'open' });
});
test.afterAll(async () => {
  await server?.stop();
});

test('tags: made, put on pages, and the sidebar filtered by them', async ({ page: ada }) => {
  test.setTimeout(120_000);
  await ada.goto(server.base);
  await ada.getByLabel('Name').fill('Ada');
  await ada.getByLabel('Email').fill('ada@lab.io');
  await ada.getByLabel('Password').fill('correct horse battery');
  await ada.getByRole('button', { name: 'Create account' }).click();
  await ada.getByPlaceholder('New workspace name').fill('Robotics lab');
  await ada.getByRole('button', { name: 'Create' }).click();
  const titles = ada.getByTestId('sidebar-page-title');
  await expect(titles).toHaveText(['Getting started']);

  // Two pages in the teamspace.
  for (const title of ['Arm calibration', 'Lunch rota']) {
    await ada.getByRole('button', { name: 'Add a page to Robotics lab' }).click();
    await ada.getByLabel('Page title').fill(title);
    await ada.getByLabel('Page title').press('Enter');
  }
  await expect(titles).toHaveText(['Arm calibration', 'Lunch rota', 'Getting started']);

  // A tag, made from the filter above the pages.
  const filter = ada.getByTestId('sidebar-filter');
  await expect(filter).toContainText('All pages');
  await filter.click();
  await ada.getByRole('menuitem', { name: 'New tag…' }).click();
  const dialog = ada.getByTestId('tags-dialog');
  await dialog.getByLabel('New tag name').fill('Research');
  await dialog.getByLabel('New tag color').selectOption('blue');
  await dialog.getByRole('button', { name: 'Add', exact: true }).click();
  await expect(dialog.getByTestId('tag-row')).toHaveCount(1);
  // The same name twice isn't a second tag.
  await dialog.getByLabel('New tag name').fill('research');
  await dialog.getByRole('button', { name: 'Add', exact: true }).click();
  await expect(dialog.getByRole('alert')).toContainText('already');
  await dialog.getByRole('button', { name: 'Done' }).click();
  await expect(dialog).toHaveCount(0);

  // On a teamspace page and a private one, from their ••• menus.
  const tag = async (title: string) => {
    const row = ada.getByTestId('sidebar-row').filter({ hasText: title });
    await row.hover();
    await row.getByRole('button', { name: 'Delete, duplicate, and more…' }).click();
    await ada.getByRole('menuitem', { name: 'Tags' }).click();
    const item = ada.getByTestId('page-tags-menu').getByRole('menuitemcheckbox', {
      name: 'Research',
    });
    await item.click();
    await expect(item).toHaveAttribute('aria-checked', 'true');
    await ada.keyboard.press('Escape');
    await ada.keyboard.press('Escape');
  };
  await tag('Arm calibration');
  await tag('Getting started');

  // A new tag made from a page's menu goes on that page too.
  const lunch = ada.getByTestId('sidebar-row').filter({ hasText: 'Lunch rota' });
  await lunch.hover();
  await lunch.getByRole('button', { name: 'Delete, duplicate, and more…' }).click();
  await ada.getByRole('menuitem', { name: 'Tags' }).click();
  await ada.getByTestId('page-tags-menu').getByRole('menuitem', { name: 'New tag…' }).click();
  await dialog.getByLabel('New tag name').fill('Team');
  await dialog.getByRole('button', { name: 'Add and tag' }).click();
  await expect(dialog).toHaveCount(0);

  // The filter: the pages with Research, from both places.
  await filter.click();
  await ada.getByRole('menuitemradio', { name: 'Research' }).click();
  await expect(filter).toContainText('Research');
  const tagged = ada.getByTestId('sidebar-section-tag');
  await expect(tagged.getByTestId('sidebar-page-title')).toHaveText([
    'Arm calibration',
    'Getting started',
  ]);
  await expect(ada.getByTestId('sidebar-section-teamspace')).toHaveCount(0);
  await filter.click();
  await ada.getByRole('menuitemradio', { name: 'Team' }).click();
  await expect(tagged.getByTestId('sidebar-page-title')).toHaveText(['Lunch rota']);

  // Private, and Shared (nothing shared with her).
  await filter.click();
  await ada.getByRole('menuitemradio', { name: 'Private' }).click();
  await expect(titles).toHaveText(['Getting started']);
  await filter.click();
  await ada.getByRole('menuitemradio', { name: 'Shared' }).click();
  await expect(ada.getByTestId('sidebar-filter-empty')).toHaveText('No pages are shared with you.');

  // The choice stays after a reload; the tags are the workspace's, on the server.
  await filter.click();
  await ada.getByRole('menuitemradio', { name: 'Research' }).click();
  await ada.reload();
  await expect(filter).toContainText('Research');
  await expect(tagged.getByTestId('sidebar-page-title')).toHaveText([
    'Arm calibration',
    'Getting started',
  ]);

  // Renamed: the filter follows. Deleted: back to all pages.
  await filter.click();
  await ada.getByRole('menuitem', { name: 'Edit tags…' }).click();
  const name = dialog.getByLabel('Name of Research');
  await name.fill('Papers');
  await name.press('Enter');
  await dialog.getByRole('button', { name: 'Done' }).click();
  await expect(filter).toContainText('Papers');
  await filter.click();
  await ada.getByRole('menuitem', { name: 'Edit tags…' }).click();
  ada.once('dialog', (d) => void d.accept());
  await dialog.getByRole('button', { name: 'Delete Papers' }).click();
  await expect(dialog.getByTestId('tag-row')).toHaveCount(1);
  await dialog.getByRole('button', { name: 'Done' }).click();
  await expect(filter).toContainText('All pages');
  await expect(titles).toHaveText(['Arm calibration', 'Lunch rota', 'Getting started']);
});
