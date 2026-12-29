/**
 * Integrations, in the browser: Ada turns on "Another Workspace" from the directory (here the
 * server's own `/mcp`, which signs in with OAuth as Linear or Notion would), connects her
 * own account from the tab it opens, sees its tools and turns one off; one-click apps turn on
 * and off; then a button on a page calls a tool and adds its answer to the page, `/` From your
 * apps puts a chip of what it finds in the text (or a pill of AI context), a pasted link of
 * the app becomes a chip, Quick find shows what the app finds, and Settings shows the
 * Activity and the app's Developer tools.
 *
 * Then drill-down (Google Chat–style): `@github` opens GitHub in the picker, → opens a
 * repository, Enter opens its Branches, and `main` is tagged as a chip that says where it is;
 * a folder further down goes in as AI context.
 */
import { expect, test } from '@playwright/test';
import { githubStandIn, turnOnGitHubStandIn } from './github-standin';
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
  // No app on yet: Browse opens first. Logos where there's one (GitHub), else our own symbol
  // on the app's colour (Slack), else a letter.
  await expect(apps.getByRole('tab', { name: 'Browse' })).toHaveAttribute('aria-selected', 'true');
  const tile = (name: string) => directory.getByTestId('directory-app').filter({ hasText: name });
  await expect(tile('GitHub').getByTestId('integration-logo').locator('svg path')).toHaveCount(1);
  await expect(tile('Slack').getByTestId('integration-glyph').locator('svg')).toHaveCount(1);
  // The category narrows the directory.
  await directory.getByLabel('Category').selectOption('Developer tools');
  await expect(directory.getByTestId('directory-app')).toHaveText([
    /GitHub/,
    /Sentry/,
    /GitLab/,
    /Hugging Face/,
  ]);
  await directory.getByLabel('Category').selectOption('all');
  // Turned on: Your apps opens, with it there to connect.
  await directory.getByRole('button', { name: 'Turn on Linear' }).click();
  await expect(apps.getByRole('tab', { name: /Your apps/ })).toHaveAttribute(
    'aria-selected',
    'true',
  );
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
  await apps.getByRole('tab', { name: 'Browse' }).click();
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

test('drill down into GitHub from `@`: repository → branches → a branch, tagged at any level', async ({
  page: bea,
}) => {
  test.setTimeout(120_000);
  const github = await githubStandIn();
  try {
    await bea.goto(server.base);
    const signUp = bea.getByRole('button', { name: 'Create an account' });
    const name = bea.getByLabel('Name');
    await expect(signUp.or(name)).toBeVisible();
    if (await signUp.isVisible()) await signUp.click();
    await name.fill('Bea');
    await bea.getByLabel('Email').fill('bea@lab.io');
    await bea.getByLabel('Password').fill('correct horse battery');
    await bea.getByRole('button', { name: 'Create account' }).click();
    await bea.getByPlaceholder('New workspace name').fill('Drone lab');
    await bea.getByRole('button', { name: 'Create' }).click();
    await expect(bea.getByTestId('sidebar-page-title')).toHaveText(['Getting started']);

    // GitHub (here a stand-in at its own address), connected with Bea's token.
    await turnOnGitHubStandIn(bea, 'Drone lab', github.url);
    await bea.keyboard.press('Control+,');
    await bea.getByRole('tab', { name: 'Integrations' }).click();
    const gh = bea.getByTestId('integration').filter({ hasText: 'GitHub' });
    await gh.getByRole('button', { name: 'Connect GitHub' }).click();
    await gh.getByLabel('Your GitHub token').fill(github.token);
    await gh.getByRole('button', { name: 'Save' }).click();
    await expect(gh.getByTestId('integration-status')).toHaveText('Connected', {
      timeout: 15_000,
    });
    await bea.keyboard.press('Escape');

    await bea.getByTestId('sidebar-page-title').filter({ hasText: 'Getting started' }).click();
    const editor = bea.getByTestId('page-editor').first();
    await editor.click();
    await bea.keyboard.press('Control+End');
    await bea.keyboard.press('Enter');
    await bea.keyboard.type('Flight code: @git');
    // `@git` → GitHub ›: the picker opens on GitHub's first level (Bea's repositories).
    await bea
      .getByTestId('mention-menu')
      .getByRole('option', { name: /GitHub/ })
      .click();
    const picker = bea.getByTestId('smart-picker');
    const trail = picker.getByTestId('smart-picker-trail');
    const items = picker.getByTestId('smart-picker-item');
    await expect(trail).toHaveText('GitHub');
    await expect(items).toHaveText([/AReX-Drone/, /soft-gripper/], { timeout: 15_000 });
    // → opens the repository: its categories.
    await bea.keyboard.press('ArrowRight');
    await expect(trail).toContainText('AReX-Drone');
    await expect(items).toHaveText([/Branches/, /Issues/, /Pull requests/, /Commits/, /Files/], {
      timeout: 15_000,
    });
    // Enter on a category opens it; typing narrows the level.
    await bea.keyboard.press('Enter');
    await expect(items).toHaveText([/main/, /pid-tuning/, /gps-failsafe/], { timeout: 15_000 });
    await expect(trail).toHaveText(/GitHub.*AReX-Drone.*Branches/);
    await bea.keyboard.type('pid');
    await expect(items).toHaveText([/pid-tuning/]);
    await bea.keyboard.press('Backspace');
    await bea.keyboard.press('Backspace');
    await bea.keyboard.press('Backspace');
    await expect(items).toHaveCount(3);
    // Enter on a branch tags it: a chip that says what it's in, and where it is on hover.
    await bea.keyboard.press('Enter');
    await expect(picker).toHaveCount(0);
    const chip = editor.getByTestId('app-chip').last();
    await expect(chip).toHaveText('AReX-Drone › main');
    await expect(chip).toHaveAttribute('href', 'https://github.com/ada-lab/AReX-Drone/tree/main');
    await chip.hover();
    await expect(bea.getByTestId('app-card-path')).toHaveText(
      'GitHub › AReX-Drone › Branches › main',
      { timeout: 15_000 },
    );
    await bea.mouse.move(0, 0);

    // From `/`: the GitHub pill, the repository's › button, Files, back up with Backspace (and
    // the breadcrumb), then a folder pinned as AI context with Shift+Enter.
    await editor.click();
    await bea.keyboard.press('Control+End');
    await bea.keyboard.press('Enter');
    await bea.keyboard.type('/your apps');
    await bea
      .getByTestId('slash-menu')
      .getByRole('option', { name: /From your apps/ })
      .click();
    await picker.getByRole('tab', { name: 'GitHub' }).click();
    await items.filter({ hasText: 'AReX-Drone' }).getByTestId('smart-picker-open').click();
    await items.filter({ hasText: 'Files' }).getByTestId('smart-picker-open').click();
    // Folders first, by name.
    await expect(items).toHaveText([/docs/, /firmware/, /README\.md/], { timeout: 15_000 });
    await bea.keyboard.press('Backspace');
    await expect(items.first()).toHaveText(/Branches/, { timeout: 15_000 });
    await bea.keyboard.press('Tab');
    await expect(trail).toHaveText(/Branches/);
    await trail.getByTestId('smart-picker-crumb').filter({ hasText: 'AReX-Drone' }).click();
    await items.filter({ hasText: 'Files' }).getByTestId('smart-picker-open').click();
    await expect(items.nth(1)).toHaveText(/firmware/, { timeout: 15_000 });
    await bea.keyboard.press('ArrowDown');
    await bea.keyboard.press('Shift+Enter');
    await expect(picker).toHaveCount(0);
    const pill = bea.getByTestId('ai-context').getByTestId('context-pill');
    await expect(pill).toHaveText('AReX-Drone › firmware');
    await expect(pill).toHaveAttribute('title', 'GitHub › AReX-Drone › Files › firmware');

    // Browsing is in Bea's Activity like everything else read from her apps.
    await bea.keyboard.press('Control+,');
    await bea.getByRole('tab', { name: 'Integrations' }).click();
    await expect(
      bea
        .getByTestId('integrations-activity')
        .getByTestId('activity-event')
        .filter({ hasText: 'Browsed' })
        .first(),
    ).toBeVisible({ timeout: 15_000 });
  } finally {
    await github.close();
  }
});
