/**
 * Integrations, in the browser: Ada turns on "Another Workspace" from the directory (here the
 * server's own `/mcp`, which signs in with OAuth as Linear or Notion would), connects her
 * own account from the tab it opens, sees its tools and turns one off; one-click apps turn on
 * and off; then a button on a page calls a tool and adds its answer to the page, `/` From your
 * apps puts a chip of what it finds in the text (or a pill of AI context), a pasted link of
 * the app becomes a chip, Quick find shows what the app finds, and Settings shows the
 * Activity and the app's Developer tools.
 */
import { expect, test } from '@playwright/test';
import { startServer, type TestServer } from './server';

let server: TestServer;

test.beforeAll(async () => {
  test.setTimeout(120_000);
  // The app is on this computer: let the server reach its own network, over http.
  server = await startServer({
    SIGNUP: 'open',
    PLUGIN_ALLOW_PRIVATE: 'true',
    PLUGIN_ALLOW_HTTP: 'true',
  });
});
test.afterAll(async () => {
  await server?.stop();
});

test('an integration is turned on, connected, and called from a button', async ({ page: ada }) => {
  test.setTimeout(150_000);
  await ada.goto(server.base);
  await ada.getByLabel('Name').fill('Ada');
  await ada.getByLabel('Email').fill('ada@lab.io');
  await ada.getByLabel('Password').fill('correct horse battery');
  await ada.getByRole('button', { name: 'Create account' }).click();
  await ada.getByPlaceholder('New workspace name').fill('Robotics lab');
  await ada.getByRole('button', { name: 'Create' }).click();
  await expect(ada.getByTestId('sidebar-page-title')).toHaveText(['Getting started']);

  // Settings → Integrations: your apps, Workspace in AI apps, and for developers.
  await ada.keyboard.press('Control+,');
  await ada.getByRole('tab', { name: 'Integrations' }).click();
  await expect(ada.getByTestId('ai-apps-url')).toHaveText(`${server.base}/mcp`);
  await expect(ada.getByTestId('integrations-panel')).toBeVisible();
  const apps = ada.getByTestId('integrations');
  await expect(apps).toContainText('No apps are on yet');

  // Linear turns on in one click (and off again).
  const directory = apps.getByTestId('integration-directory');
  // Logos where there's one (GitHub), a letter otherwise (Slack).
  const tile = (name: string) => directory.getByTestId('directory-app').filter({ hasText: name });
  await expect(tile('GitHub').getByTestId('integration-logo').locator('svg path')).toHaveCount(1);
  await expect(tile('Slack').getByTestId('integration-letter')).toHaveText('S');
  await directory.getByRole('button', { name: 'Turn on Linear' }).click();
  const linear = apps.getByTestId('integration').filter({ hasText: 'Linear' });
  await expect(linear.getByTestId('integration-status')).toHaveText('Not connected');
  await expect(directory.getByRole('button', { name: 'Turn on Linear' })).toHaveCount(0);
  await linear.getByRole('button', { name: 'Settings for Linear' }).click();
  await expect(linear.getByTestId('redirect-url')).toHaveText(
    `${server.base}/api/plugins/oauth/callback`,
  );
  await linear.getByRole('button', { name: 'Remove Linear' }).click();
  await expect(apps.getByTestId('integration')).toHaveCount(0);

  // Another Workspace asks for its address.
  await directory.getByRole('button', { name: 'Turn on Another Workspace' }).click();
  const form = directory.getByTestId('turn-on-app');
  await form.getByLabel('MCP server address').fill(`${server.base}/mcp`);
  await form.getByRole('button', { name: 'Turn on' }).click();
  const item = apps.getByTestId('integration').filter({ hasText: 'Another Workspace' });
  await expect(item.getByTestId('integration-status')).toHaveText('Not connected');

  // Ada connects her own account: the other app's consent in a new tab, then back here.
  const [tab] = await Promise.all([
    ada.context().waitForEvent('page'),
    item.getByRole('button', { name: 'Connect Another Workspace' }).click(),
  ]);
  await expect(tab.getByRole('heading', { name: /Connect Workspace to Workspace/ })).toBeVisible({
    timeout: 15_000,
  });
  await tab.getByLabel(/Read and edit/).check();
  await tab.getByRole('button', { name: 'Allow' }).click();
  await expect(tab.getByRole('heading', { name: 'Connected Another Workspace' })).toBeVisible();
  await tab.close();

  // Back in Settings: connected, with its tools; one turned off.
  await ada.bringToFront();
  await ada.evaluate(() => window.dispatchEvent(new Event('focus')));
  await expect(item.getByTestId('integration-status')).toHaveText('Connected', { timeout: 15_000 });
  await expect(item.getByRole('button', { name: 'Disconnect Another Workspace' })).toBeVisible();
  await item.getByRole('button', { name: 'Settings for Another Workspace' }).click();
  await expect(item.getByLabel('Allow search', { exact: true })).toBeChecked();
  await item.getByLabel('Allow create_page').uncheck();
  await expect(item.getByLabel('Allow create_page')).not.toBeChecked();
  await ada.keyboard.press('Escape');

  // A button on a page: search the lab through the integration, the answer added to the page.
  await ada.getByTestId('sidebar-page-title').filter({ hasText: 'Getting started' }).click();
  const editor = ada.getByTestId('page-editor').first();
  await editor.click();
  await ada.keyboard.press('Control+End');
  await ada.keyboard.press('Enter');
  await ada.keyboard.type('/button');
  await expect(ada.getByTestId('slash-menu').getByRole('option').first()).toBeVisible();
  await ada.keyboard.press('Enter');
  const dialog = ada.getByTestId('button-editor');
  await dialog.getByLabel('Button label').fill('Find pages');
  await dialog.getByRole('button', { name: 'Add a step' }).click();
  await ada
    .getByTestId('add-step-menu')
    .getByRole('menuitem', { name: 'Call an integration' })
    .click();
  const step = dialog.getByTestId('plugin-call');
  await step.getByLabel('Integration').selectOption({ label: 'Another Workspace' });
  // The tool turned off isn't offered.
  await expect(step.getByLabel('Tool').locator('option', { hasText: 'create_page' })).toHaveCount(
    0,
  );
  await step.getByLabel('Tool').selectOption('search');
  await step.getByLabel('Value of query').selectOption('fixed');
  await step.getByLabel('query', { exact: true }).fill('Getting');
  await step.getByLabel('Where the answer goes').selectOption('append');
  await dialog.getByRole('button', { name: 'Done', exact: true }).click();
  await expect(dialog).toHaveCount(0);

  await ada.getByTestId('button-block').getByRole('button', { name: 'Find pages' }).click();
  await expect(editor).toContainText('"title":"Getting started"', { timeout: 15_000 });

  // `/` From your apps: a small popover, results grouped by app (icon, title, one line);
  // Enter puts a chip in the text (no tool forms, no raw answers).
  const openPicker = async () => {
    await editor.click();
    await ada.keyboard.press('Control+End');
    await ada.keyboard.press('Enter');
    await ada.keyboard.type('/your apps');
    await ada
      .getByTestId('slash-menu')
      .getByRole('option', { name: /From your apps/ })
      .click();
    return ada.getByTestId('smart-picker');
  };
  let picker = await openPicker();
  await expect(picker.getByTestId('smart-picker-pill').first()).toHaveText('All');
  await expect(picker.getByText(/run one of an app/i)).toHaveCount(0);
  await picker.getByLabel('Search your apps').fill('Getting');
  const found = picker.getByTestId('smart-picker-item').filter({ hasText: 'Getting started' });
  await expect(found.first()).toBeVisible({ timeout: 15_000 });
  await expect(picker.getByRole('group', { name: 'Another Workspace' })).toBeVisible();
  await ada.keyboard.press('Enter');
  await expect(picker).toHaveCount(0);
  const chips = editor.getByTestId('app-chip');
  await expect(chips).toHaveCount(1);
  await expect(chips.first()).toContainText('Getting started');
  const link = (await chips.first().getAttribute('href'))!;
  expect(link).toMatch(/#page=/);
  // Hovering shows what it is, read with Ada's own connection.
  await chips.first().hover();
  await expect(ada.getByTestId('app-card')).toContainText('Getting started', { timeout: 15_000 });
  await ada.mouse.move(0, 0);

  // A link of a connected app, pasted: a chip straight away.
  const paste = (text: string) =>
    ada.evaluate((t) => {
      const data = new DataTransfer();
      data.setData('text/plain', t);
      document.activeElement!.dispatchEvent(
        new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }),
      );
    }, text);
  await editor.click();
  await ada.keyboard.press('Control+End');
  await ada.keyboard.press('Enter');
  await ada.keyboard.type('See ');
  await paste(link);
  await expect(chips).toHaveCount(2);
  await expect(chips.nth(1)).toContainText('Getting started', { timeout: 15_000 });
  await expect(ada.getByTestId('paste-url-menu')).toHaveCount(0);
  // Undo: the plain link; Redo: the chip again.
  await ada.keyboard.press('Control+z');
  await expect(chips).toHaveCount(1);
  await expect(editor.getByRole('link', { name: link, exact: true }).last()).toBeVisible();
  await ada.keyboard.press('Control+Shift+z');
  await expect(chips).toHaveCount(2);
  // Any other link still asks how to paste it.
  await ada.keyboard.press('Control+End');
  await ada.keyboard.press('Enter');
  await paste('https://example.com/robots');
  await expect(ada.getByTestId('paste-url-menu')).toBeVisible();
  await ada.keyboard.press('Escape');

  // Shift+Enter: AI context instead, a removable pill above the page (only what it is is kept;
  // an AI app reads its contents with `get_ai_context`, as whoever asks).
  picker = await openPicker();
  await picker.getByLabel('Search your apps').fill('Getting');
  await expect(found.first()).toBeVisible({ timeout: 15_000 });
  await ada.keyboard.press('Shift+Enter');
  await expect(picker).toHaveCount(0);
  const pills = ada.getByTestId('ai-context').getByTestId('context-pill');
  await expect(pills).toHaveCount(1);
  await expect(pills.first()).toContainText('Getting started');
  await pills
    .first()
    .getByRole('button', { name: /Remove Getting started/ })
    .click();
  await expect(ada.getByTestId('ai-context')).toHaveCount(0);

  // Quick find: pages, then what the connected apps find.
  await ada.keyboard.press('Control+k');
  await ada.getByLabel('Search pages').fill('Getting');
  const appHit = ada.getByTestId('quick-find-app-result').first();
  await expect(appHit).toContainText('Getting started', { timeout: 15_000 });
  await expect(appHit).toContainText('Another Workspace');
  await expect(appHit).toHaveAttribute('href', /^https?:\/\//);
  await ada.keyboard.press('Escape');

  // Settings → Integrations: what was read and when (Activity), and the raw tool runner only
  // under the app's Developer tools.
  await ada.keyboard.press('Control+,');
  await ada.getByRole('tab', { name: 'Integrations' }).click();
  const activity = ada.getByTestId('integrations-activity');
  await expect(
    activity.getByTestId('activity-event').filter({ hasText: 'Searched' }).first(),
  ).toBeVisible({
    timeout: 15_000,
  });
  await expect(
    activity.getByTestId('activity-event').filter({ hasText: 'Connected' }).first(),
  ).toBeVisible();
  const app = ada.getByTestId('integration').filter({ hasText: 'Another Workspace' });
  await app.getByRole('button', { name: 'Settings for Another Workspace' }).click();
  const dev = app.getByTestId('developer-tools');
  await dev.getByText('Developer tools').click();
  await expect(dev.getByLabel('Tool of Another Workspace to run')).toBeVisible({ timeout: 15_000 });
});
