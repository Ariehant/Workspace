/**
 * The README's screenshots of AI apps on a server: an app asks to connect (the consent page),
 * writes a page in the person's workspace, and is listed in Settings → Integrations with another
 * one that may only read. And integrations: an issue tracker (a stand-in, a token of one's own),
 * another Workspace (OAuth) and Linear turned on in Settings → Integrations; a button that files
 * a page as an issue; `/` From your apps (a chip, its hover card, a pill of AI context); Quick
 * find in one's apps; a link's preview read by the app it belongs to; and the Activity.
 * Skipped unless asked for (build the web app first):
 *
 *   README_SHOTS=../../docs/images npx playwright test e2e/readme-shots.spec.ts
 */
import { createHash, randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { resolve } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { Server as McpServer } from '@modelcontextprotocol/sdk/server/index.js';
import { githubStandIn, turnOnGitHubStandIn } from './github-standin';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { expect, test, type BrowserContext, type Page } from '@playwright/test';
import { startServer, type TestServer } from './server';

const out = process.env.README_SHOTS ? resolve(process.env.README_SHOTS) : null;
test.skip(!out, 'Only when making the README screenshots (README_SHOTS=<dir>)');

const viewport = { width: 1440, height: 900 };
let server: TestServer;

test.beforeAll(async () => {
  test.setTimeout(120_000);
  // Apps on this computer (the stand-in app, the server's own /mcp): its own network, http.
  if (out) {
    server = await startServer({
      SIGNUP: 'open',
      PLUGIN_ALLOW_PRIVATE: 'true',
      PLUGIN_ALLOW_HTTP: 'true',
    });
  }
});
test.afterAll(async () => {
  await server?.stop();
});

async function shot(page: Page, name: string) {
  await page.waitForTimeout(600);
  await page.screenshot({ path: `${out}/${name}.png` });
}

/** Where an app on this computer receives the code (a browser follows the redirect there). */
async function callbackServer() {
  let answer: URL | null = null;
  const http = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (url.pathname === '/oauth/callback') answer = url;
    res.end('Connected. You can close this window.');
  });
  await new Promise<void>((done) => http.listen(0, '127.0.0.1', () => done()));
  const { port } = http.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}/oauth/callback`,
    answer: () => answer,
    close: () => new Promise<void>((done) => http.close(() => done())),
  };
}

/**
 * An app registers and sends the person's browser to Workspace. With `screenshot`, the consent
 * page is kept as that picture before the answer. Returns an MCP client working as her.
 */
async function connectApp(
  browser: BrowserContext,
  name: string,
  access: 'read' | 'write',
  screenshot?: string,
) {
  const app = await callbackServer();
  const registered = (await (
    await fetch(`${server.base}/oauth/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ client_name: name, redirect_uris: [app.url] }),
    })
  ).json()) as { client_id: string };
  const verifier = randomBytes(32).toString('base64url');
  const authorize = new URL(`${server.base}/oauth/authorize`);
  for (const [k, v] of Object.entries({
    response_type: 'code',
    client_id: registered.client_id,
    redirect_uri: app.url,
    state: 'st',
    code_challenge: createHash('sha256').update(verifier).digest('base64url'),
    code_challenge_method: 'S256',
    scope: 'workspace:read workspace:write',
    resource: `${server.base}/mcp`,
  }))
    authorize.searchParams.set(k, v);

  const page = await browser.newPage();
  await page.goto(authorize.href);
  const consent = page.getByRole('heading', { name: new RegExp(`Connect ${name}`) });
  const signIn = page.getByRole('heading', { name: 'Sign in' });
  await expect(consent.or(signIn)).toBeVisible();
  if (await signIn.isVisible()) {
    await page.getByLabel('Email').fill('ada@lab.io');
    await page.getByLabel('Password').fill('correct horse battery');
    await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  }
  await expect(consent).toBeVisible();
  await page.getByLabel(access === 'write' ? /Read and edit/ : /Read only/).check();
  if (screenshot) await shot(page, screenshot);
  await page.getByRole('button', { name: 'Allow' }).click();
  await expect.poll(() => app.answer()?.searchParams.get('code')).toBeTruthy();
  await page.close();
  await app.close();

  const tokens = (await (
    await fetch(`${server.base}/oauth/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code: app.answer()!.searchParams.get('code')!,
        code_verifier: verifier,
        client_id: registered.client_id,
        redirect_uri: app.url,
        resource: `${server.base}/mcp`,
      }),
    })
  ).json()) as { access_token: string };
  const client = new Client({ name, version: '1' });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`${server.base}/mcp`), {
      requestInit: { headers: { authorization: `Bearer ${tokens.access_token}` } },
    }),
  );
  return client;
}

test('README screenshots: AI apps over MCP', async ({ browser }) => {
  test.setTimeout(180_000);
  // Ada has a workspace.
  const ada = await browser.newPage({ viewport });
  await ada.goto(server.base);
  await ada.getByLabel('Name').fill('Ada');
  await ada.getByLabel('Email').fill('ada@lab.io');
  await ada.getByLabel('Password').fill('correct horse battery');
  await ada.getByRole('button', { name: 'Create account' }).click();
  await ada.getByPlaceholder('New workspace name').fill('Robotics lab');
  await ada.getByRole('button', { name: 'Create' }).click();
  await expect(ada.getByTestId('sidebar-page-title')).toHaveText(['Getting started']);

  // An AI app asks to connect; she allows it to read and edit, in another browser window.
  const elsewhere = await browser.newContext({ viewport });
  const research = await connectApp(elsewhere, 'Research agent', 'write', 'ai-consent');
  try {
    const found = (await research.callTool({ name: 'search', arguments: { query: 'Getting' } }))
      .structuredContent as { results: { id: string }[] };
    const made = await research.callTool({
      name: 'create_page',
      arguments: {
        parent_id: found.results[0]!.id,
        parent_type: 'page',
        title: 'Soft gripper literature review',
        content: [
          'Five papers on soft grippers for mixed parts, read and summarised for the lab.',
          '',
          '## What they found',
          '',
          '| Paper | Gripper | Payload | Takeaway |',
          '| --- | --- | --- | --- |',
          '| Fin-ray fingers (2024) | Passive, TPU | 1.5 kg | Cheap, adapts to shape |',
          '| Granular jamming (2025) | Vacuum bag | 3 kg | Best on odd shapes, slow |',
          '| Electroadhesive pads (2025) | Flat pads | 0.8 kg | Flat parts only |',
          '',
          '## Worth trying here',
          '',
          '- Fin-ray fingers on the existing wrist: no new controller',
          '- A jamming pad for the bin-picking cell',
          '',
          '> Summary written by Research agent; check the numbers against the papers.',
        ].join('\n'),
      },
    });
    expect(made.isError).toBeFalsy();
  } finally {
    await research.close();
  }
  // In her workspace at once: a sub-page of Getting started.
  await ada.keyboard.press('Control+k');
  await ada.getByLabel('Search pages').fill('Soft gripper');
  const result = ada.getByTestId('quick-find-result').first();
  await expect(result).toContainText('Soft gripper literature review', { timeout: 15_000 });
  await result.click();
  await expect(ada.getByTestId('page-editor').locator('table')).toBeVisible();
  await ada.mouse.click(1380, 860);
  await shot(ada, 'ai-agent-web');

  // A second app that may only read; both are listed in Settings → AI apps.
  (await connectApp(elsewhere, 'Lab assistant', 'read')).close();
  await ada.keyboard.press('Control+,');
  await ada.getByRole('tab', { name: 'Integrations' }).click();
  const panel = ada.getByTestId('ai-apps');
  await expect(panel.getByTestId('ai-app')).toHaveCount(2);
  await panel.evaluate((e) => e.parentElement!.scrollIntoView());
  await shot(ada, 'ai-apps');
  await elsewhere.close();
});

/** The stand-in tracker's open issues. */
const ISSUES = [
  {
    title: '#38 Gripper drops parts above 1.2 kg',
    html_url: 'https://issues.example.com/lab/38',
    body: 'Fin-ray fingers lose grip on the heavier castings.',
  },
  {
    title: '#40 Recalibrate the gripper after the wrist swap',
    html_url: 'https://issues.example.com/lab/40',
    body: 'Offsets drifted by 2 mm since Tuesday.',
  },
  {
    title: '#41 Wash station leaves water on parts',
    html_url: 'https://issues.example.com/lab/41',
    body: 'The gripper and the vision check both struggle with wet parts.',
  },
];

/** A stand-in issue tracker's MCP server, behind a token. */
async function issueTracker() {
  const KEY = 'Bearer it_demo_key';
  let next = 41;
  const http = createServer(async (req, res) => {
    if (req.headers.authorization !== KEY) {
      res.writeHead(401).end();
      return;
    }
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : undefined;
    const mcp = new McpServer(
      { name: 'issues', version: '1.0.0' },
      { capabilities: { tools: {} } },
    );
    const text = { type: 'object', properties: {} } as const;
    mcp.setRequestHandler(ListToolsRequestSchema, async () => ({
      tools: [
        {
          name: 'create_issue',
          title: 'Create an issue',
          description: 'Files a new issue in the lab’s tracker.',
          inputSchema: {
            type: 'object',
            properties: {
              title: { type: 'string', description: 'The issue’s title' },
              body: { type: 'string', description: 'Details, in Markdown' },
              label: { type: 'string', description: 'bug, task or idea' },
            },
            required: ['title'],
          },
        },
        {
          name: 'search',
          title: 'Search issues',
          description: 'Finds open issues by words in them.',
          inputSchema: {
            type: 'object',
            properties: { query: { type: 'string', description: 'Words to look for' } },
            required: ['query'],
          },
          annotations: { readOnlyHint: true },
        },
        {
          name: 'close_issue',
          title: 'Close an issue',
          description: 'Closes an issue by its number.',
          inputSchema: { type: 'object', properties: { number: { type: 'number' } } },
        },
        {
          name: 'list_labels',
          title: 'List labels',
          description: 'The labels issues can have.',
          inputSchema: text,
          annotations: { readOnlyHint: true },
        },
      ],
    }));
    mcp.setRequestHandler(CallToolRequestSchema, async (request) => {
      const args = (request.params.arguments ?? {}) as {
        title?: string;
        label?: string;
        query?: string;
      };
      if (request.params.name === 'search') {
        const words = (args.query ?? '').toLowerCase();
        const items = ISSUES.filter((i) => `${i.title} ${i.body}`.toLowerCase().includes(words));
        return { content: [{ type: 'text', text: JSON.stringify({ items }) }] };
      }
      next++;
      return {
        content: [
          {
            type: 'text',
            text: `Filed as **issue #${next}** (${args.label ?? 'task'}): ${args.title ?? ''}`,
          },
        ],
      };
    });
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    await mcp.connect(transport);
    await transport.handleRequest(req, res, body);
  });
  await new Promise<void>((done) => http.listen(0, '127.0.0.1', () => done()));
  const { port } = http.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}/mcp`,
    key: KEY,
    close: () =>
      new Promise<void>((done) => {
        http.closeAllConnections();
        http.close(() => done());
      }),
  };
}

test('integrations: apps turned on and connected, a button, `/`, Quick find and a preview', async ({
  browser,
}) => {
  test.setTimeout(240_000);
  const tracker = await issueTracker();
  const context = await browser.newContext({ viewport, deviceScaleFactor: 2 });
  const lin = await context.newPage();
  await lin.goto(server.base);
  // The server has an account already (Ada's, above), so the form starts as sign in.
  const signUp = lin.getByRole('button', { name: 'Create an account' });
  const name = lin.getByLabel('Name');
  await expect(signUp.or(name)).toBeVisible();
  if (await signUp.isVisible()) await signUp.click();
  await name.fill('Lin');
  await lin.getByLabel('Email').fill('lin@lab.io');
  await lin.getByLabel('Password').fill('correct horse battery');
  await lin.getByRole('button', { name: 'Create account' }).click();
  await lin.getByPlaceholder('New workspace name').fill('Robotics lab');
  await lin.getByRole('button', { name: 'Create' }).click();
  await expect(lin.getByTestId('sidebar-page-title')).toHaveText(['Getting started']);

  await lin.keyboard.press('Control+,');
  await lin.getByRole('tab', { name: 'Integrations' }).click();
  const apps = lin.getByTestId('integrations');
  const directory = apps.getByTestId('integration-directory');
  const item = (name: string) => apps.getByTestId('integration').filter({ hasText: name });

  // The issue tracker, by its address: each person connects with a token of their own.
  await directory.getByRole('button', { name: 'Add an app by its MCP address' }).click();
  let form = directory.getByTestId('turn-on-app');
  await form.getByLabel('App name').fill('Issue tracker');
  await form.getByLabel('MCP server address').fill(tracker.url);
  await form.getByLabel('People connect with').selectOption('header');
  await form.getByRole('button', { name: 'Turn on' }).click();
  await item('Issue tracker').getByRole('button', { name: 'Connect Issue tracker' }).click();
  await item('Issue tracker').getByLabel('Your Issue tracker token').fill(tracker.key);
  await item('Issue tracker').getByRole('button', { name: 'Save' }).click();
  await expect(item('Issue tracker').getByTestId('integration-status')).toHaveText('Connected');

  // Another Workspace (here, this one's own /mcp), connected with OAuth in a new tab.
  await apps.getByRole('tab', { name: 'Browse' }).click();
  await directory.getByRole('button', { name: 'Turn on Another Workspace' }).click();
  form = directory.getByTestId('turn-on-app');
  await form.getByLabel('MCP server address').fill(`${server.base}/mcp`);
  await form.getByRole('button', { name: 'Turn on' }).click();
  const [tab] = await Promise.all([
    context.waitForEvent('page'),
    item('Another Workspace').getByRole('button', { name: 'Connect Another Workspace' }).click(),
  ]);
  await tab.getByLabel(/Read only/).check();
  await tab.getByRole('button', { name: 'Allow' }).click();
  await expect(tab.getByRole('heading', { name: 'Connected Another Workspace' })).toBeVisible();
  await tab.close();
  await lin.bringToFront();
  await lin.evaluate(() => window.dispatchEvent(new Event('focus')));
  await expect(item('Another Workspace').getByTestId('integration-status')).toHaveText(
    'Connected',
    { timeout: 15_000 },
  );
  // Linear, in one click (each person then connects their own account).
  await apps.getByRole('tab', { name: 'Browse' }).click();
  await directory.getByRole('button', { name: 'Turn on Linear' }).click();
  await expect(item('Linear').getByTestId('integration-status')).toHaveText('Not connected');
  await item('Issue tracker').getByRole('button', { name: 'Settings for Issue tracker' }).click();
  await item('Issue tracker').getByLabel('Allow close_issue').uncheck();
  await item('Issue tracker').getByRole('button', { name: 'Settings for Issue tracker' }).click();
  await apps.evaluate((e) => e.parentElement!.scrollIntoView());
  await shot(lin, 'integrations');
  await lin.keyboard.press('Escape');

  // A page with a button that files it as an issue, the answer added below.
  await lin.getByTestId('sidebar-page-title').filter({ hasText: 'Getting started' }).click();
  await lin.getByRole('button', { name: 'New page', exact: true }).click();
  await lin.getByLabel('Page title').fill('Gripper slips on wet parts');
  await lin.getByLabel('Page title').press('Enter');
  const editor = lin.getByTestId('page-editor').first();
  await expect(editor).toBeFocused();
  await lin.keyboard.type('The soft gripper loses its hold on parts fresh from the wash station.');
  await lin.keyboard.press('Enter');
  await lin.keyboard.type('/button');
  await expect(lin.getByTestId('slash-menu').getByRole('option').first()).toBeVisible();
  await lin.keyboard.press('Enter');
  const dialog = lin.getByTestId('button-editor');
  await dialog.getByLabel('Button label').fill('File as an issue');
  await dialog.getByRole('button', { name: 'Add a step' }).click();
  await lin
    .getByTestId('add-step-menu')
    .getByRole('menuitem', { name: 'Call an integration' })
    .click();
  const step = dialog.getByTestId('plugin-call');
  await step.getByLabel('Integration').selectOption({ label: 'Issue tracker' });
  await step.getByLabel('Tool').selectOption('create_issue');
  await step.getByLabel('Value of title').selectOption('title');
  await step.getByLabel('Value of body').selectOption('content');
  await step.getByLabel('Value of label').selectOption('fixed');
  await step.getByLabel('label', { exact: true }).fill('bug');
  await step.getByLabel('Where the answer goes').selectOption('append');
  await shot(lin, 'integration-step');
  await dialog.getByRole('button', { name: 'Done', exact: true }).click();
  await expect(dialog).toHaveCount(0);
  await lin.getByTestId('button-block').getByRole('button', { name: 'File as an issue' }).click();
  await expect(editor).toContainText('issue #42', { timeout: 15_000 });
  await lin.mouse.click(1380, 860);
  await shot(lin, 'integration-answer');

  // `/` From your apps: one search box, app pills, results grouped by app; Enter puts a chip
  // in the text, and hovering the chip shows what it is.
  await editor.click();
  await lin.keyboard.press('Control+End');
  await lin.keyboard.press('Enter');
  await lin.keyboard.type('Related: ');
  await lin.keyboard.type('/your apps');
  await lin
    .getByTestId('slash-menu')
    .getByRole('option', { name: /From your apps/ })
    .click();
  const picker = lin.getByTestId('smart-picker');
  await picker.getByLabel('Search your apps').fill('gripper');
  const hits = picker.getByTestId('smart-picker-item');
  await expect(hits.filter({ hasText: '#40' })).toHaveCount(1, { timeout: 15_000 });
  await picker.getByRole('tab', { name: 'Issue tracker' }).click();
  await expect(hits).toHaveCount(3, { timeout: 15_000 });
  await shot(lin, 'integration-insert');
  await hits.filter({ hasText: '#40 Recalibrate' }).click();
  const chip = editor.getByTestId('app-chip').first();
  await expect(chip).toContainText('#40 Recalibrate the gripper after the wrist swap');
  await chip.hover();
  await expect(lin.getByTestId('app-card')).toBeVisible({ timeout: 15_000 });
  await shot(lin, 'integration-chip');
  await lin.mouse.move(0, 0);

  // Shift+Enter: pinned as AI context instead (a pill above the page for AI apps to read).
  await editor.click();
  await lin.keyboard.press('Control+End');
  await lin.keyboard.press('Enter');
  await lin.keyboard.type('/your apps');
  await lin
    .getByTestId('slash-menu')
    .getByRole('option', { name: /From your apps/ })
    .click();
  await picker.getByLabel('Search your apps').fill('gripper');
  await expect(hits.filter({ hasText: '#41' })).toHaveCount(1, { timeout: 15_000 });
  await hits.filter({ hasText: '#41' }).click({ modifiers: ['Shift'] });
  await expect(lin.getByTestId('context-pill')).toHaveCount(1);
  await lin.mouse.click(1380, 860);
  await shot(lin, 'ai-context');

  // Drill-down: `@git` → GitHub ›, a repository's categories, then its branches, in the same box.
  const github = await githubStandIn();
  await turnOnGitHubStandIn(lin, 'Robotics lab', github.url, github.token);
  // Settings → Integrations lists the apps again (the picker's pills come from that list).
  await lin.keyboard.press('Control+,');
  await lin.getByRole('tab', { name: 'Integrations' }).click();
  await expect(item('GitHub').getByTestId('integration-status')).toHaveText('Connected');
  await lin.keyboard.press('Escape');
  await editor.click();
  await lin.keyboard.press('Control+End');
  await lin.keyboard.press('Enter');
  await lin.keyboard.type('Flight code: @git');
  await lin
    .getByTestId('mention-menu')
    .getByRole('option', { name: /GitHub/ })
    .click();
  await expect(hits).toHaveText([/AReX-Drone/, /soft-gripper/], { timeout: 15_000 });
  await lin.keyboard.press('ArrowRight');
  await expect(hits.first()).toHaveText(/Branches/, { timeout: 15_000 });
  await lin.keyboard.press('Enter');
  await expect(hits).toHaveCount(3, { timeout: 15_000 });
  await lin.keyboard.press('ArrowDown');
  await shot(lin, 'integration-drilldown');
  await lin.keyboard.press('Enter');
  await expect(editor.getByTestId('app-chip').last()).toHaveText('AReX-Drone › pid-tuning');
  await github.close();

  // A link to this page, as a bookmark: its preview read by the app it belongs to.
  const pageId = await lin
    .locator('[data-page-id]')
    .filter({ hasText: 'Gripper slips on wet parts' })
    .first()
    .getAttribute('data-page-id');
  const pageLink = `${new URL(lin.url()).origin}${new URL(lin.url()).pathname}#page=${pageId}`;
  await editor.click();
  await lin.keyboard.press('Control+End');
  await lin.keyboard.press('Enter');
  await lin.keyboard.type('/bookmark');
  await expect(lin.getByTestId('slash-menu').getByRole('option').first()).toBeVisible();
  await lin.keyboard.press('Enter');
  await lin.getByLabel('Bookmark link').fill(pageLink);
  await lin.getByLabel('Bookmark link').press('Enter');
  await expect(lin.getByTestId('bookmark').last()).toContainText('Gripper slips on wet parts', {
    timeout: 15_000,
  });
  await lin.mouse.click(1380, 860);
  await lin.getByTestId('bookmark').last().scrollIntoViewIfNeeded();
  await shot(lin, 'integration-preview');

  // Quick find: the pages, then what the connected apps find.
  await lin.keyboard.press('Control+k');
  await lin.getByLabel('Search pages').fill('gripper');
  await expect(lin.getByTestId('quick-find-app-result').first()).toBeVisible({ timeout: 15_000 });
  await expect(lin.getByTestId('quick-find-app-result')).toContainText([/#38/, /#40/, /#41/]);
  await shot(lin, 'integration-quick-find');
  await lin.keyboard.press('Escape');

  // Settings → Integrations → Activity: what was connected and read, and when.
  await lin.keyboard.press('Control+,');
  await lin.getByRole('tab', { name: 'Integrations' }).click();
  const activity = lin.getByTestId('integrations-activity');
  await expect(activity.getByTestId('activity-event').first()).toBeVisible({ timeout: 15_000 });
  await activity.scrollIntoViewIfNeeded();
  await shot(lin, 'integrations-activity');
  await context.close();
  await tracker.close();
});
