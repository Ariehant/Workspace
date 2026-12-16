/**
 * Plugins, in the browser: Ada adds another app's MCP server (here the server's own `/mcp`,
 * which signs in with OAuth as GitHub or Slack would), signs it in from the tab it opens,
 * sees its tools and turns one off; then a button on a page calls a tool and adds its answer
 * to the page.
 */
import { expect, test } from '@playwright/test';
import { startServer, type TestServer } from './server';

let server: TestServer;

test.beforeAll(async () => {
  test.setTimeout(120_000);
  // The plugin is on this computer: let the server reach its own network, over http.
  server = await startServer({
    SIGNUP: 'open',
    PLUGIN_ALLOW_PRIVATE: 'true',
    PLUGIN_ALLOW_HTTP: 'true',
  });
});
test.afterAll(async () => {
  await server?.stop();
});

test('a plugin is added, signed in, and called from a button', async ({ page: ada }) => {
  test.setTimeout(150_000);
  await ada.goto(server.base);
  await ada.getByLabel('Name').fill('Ada');
  await ada.getByLabel('Email').fill('ada@lab.io');
  await ada.getByLabel('Password').fill('correct horse battery');
  await ada.getByRole('button', { name: 'Create account' }).click();
  await ada.getByPlaceholder('New workspace name').fill('Robotics lab');
  await ada.getByRole('button', { name: 'Create' }).click();
  await expect(ada.getByTestId('sidebar-page-title')).toHaveText(['Getting started']);

  // Settings → Plugins: both ways on one page.
  await ada.keyboard.press('Control+,');
  await ada.getByRole('tab', { name: 'Plugins' }).click();
  await expect(ada.getByTestId('ai-apps-url')).toHaveText(`${server.base}/mcp`);
  const plugins = ada.getByTestId('plugins');
  await expect(plugins).toContainText('No plugins yet');
  await plugins.getByRole('button', { name: 'Add a plugin' }).click();
  const form = plugins.getByTestId('add-plugin');
  await form.getByLabel('Plugin name').fill('Lab workspace');
  await form.getByLabel('MCP server address').fill(`${server.base}/mcp`);
  await expect(form.getByLabel('Sign in with')).toHaveValue('oauth');
  await expect(form).toContainText(`${server.base}/api/plugins/oauth/callback`);

  // Its sign-in opens in a new tab: the other app's consent, then back here.
  const [tab] = await Promise.all([
    ada.context().waitForEvent('page'),
    form.getByRole('button', { name: 'Add and sign in' }).click(),
  ]);
  await expect(tab.getByRole('heading', { name: /Connect Workspace to Workspace/ })).toBeVisible({
    timeout: 15_000,
  });
  await tab.getByLabel(/Read and edit/).check();
  await tab.getByRole('button', { name: 'Allow' }).click();
  await expect(tab.getByRole('heading', { name: 'Connected Lab workspace' })).toBeVisible();
  await tab.close();

  // Back in Settings: connected, with its tools; one turned off.
  await ada.bringToFront();
  await ada.evaluate(() => window.dispatchEvent(new Event('focus')));
  const item = plugins.getByTestId('plugin');
  await expect(item.getByTestId('plugin-status')).toHaveText('Connected', { timeout: 15_000 });
  await item.getByRole('button', { name: 'Tools' }).click();
  await expect(item.getByLabel('Allow search', { exact: true })).toBeChecked();
  await item.getByLabel('Allow create_page').uncheck();
  await expect(item.getByLabel('Allow create_page')).not.toBeChecked();
  await ada.keyboard.press('Escape');

  // A button on a page: search the lab through the plugin, the answer added to the page.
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
  await ada.getByTestId('add-step-menu').getByRole('menuitem', { name: 'Call a plugin' }).click();
  const step = dialog.getByTestId('plugin-call');
  await step.getByLabel('Plugin').selectOption({ label: 'Lab workspace' });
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
});
