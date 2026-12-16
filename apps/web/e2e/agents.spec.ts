/**
 * An AI app connects to Workspace over MCP (as ChatGPT or Claude would): it sends Ada's
 * browser to Workspace, she signs in and allows it (Read and edit, her workspace), the code
 * comes back to the app, and the app works in her workspace. Then she sees it in Settings →
 * AI apps and disconnects it.
 */
import { createHash, randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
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

/**
 * Where the app receives the code: a server of its own on this computer, as a desktop or
 * command-line agent has (a browser follows the redirect there).
 */
async function callbackServer() {
  let answer: URL | null = null;
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    // Only the callback (a browser asks for a favicon too).
    if (url.pathname === '/oauth/callback') answer = url;
    res.end('Connected. You can close this window.');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}/oauth/callback`,
    answer: () => answer,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

test('an AI app is allowed by its person, works as her, and is disconnected', async ({
  browser,
}) => {
  test.setTimeout(120_000);
  // Ada has a workspace with a page.
  const ada = await browser.newPage();
  await ada.goto(server.base);
  await ada.getByLabel('Name').fill('Ada');
  await ada.getByLabel('Email').fill('ada@lab.io');
  await ada.getByLabel('Password').fill('correct horse battery');
  await ada.getByRole('button', { name: 'Create account' }).click();
  await ada.getByPlaceholder('New workspace name').fill('Robotics lab');
  await ada.getByRole('button', { name: 'Create' }).click();
  await expect(ada.getByTestId('sidebar-page-title')).toHaveText(['Getting started']);

  // The app registers, and sends Ada (signed out, in another browser) to authorize it.
  const app = await callbackServer();
  const CALLBACK = app.url;
  const registered = (await (
    await fetch(`${server.base}/oauth/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ client_name: 'Research agent', redirect_uris: [CALLBACK] }),
    })
  ).json()) as { client_id: string };
  const verifier = randomBytes(32).toString('base64url');
  const authorize = new URL(`${server.base}/oauth/authorize`);
  for (const [k, v] of Object.entries({
    response_type: 'code',
    client_id: registered.client_id,
    redirect_uri: CALLBACK,
    state: 'st-1',
    code_challenge: createHash('sha256').update(verifier).digest('base64url'),
    code_challenge_method: 'S256',
    scope: 'workspace:read workspace:write',
    resource: `${server.base}/mcp`,
  }))
    authorize.searchParams.set(k, v);

  const context = await browser.newContext();
  const page = await context.newPage();
  await page.goto(authorize.href);
  // Signed out: Workspace's sign-in first, then straight back to the app's request.
  await page.getByLabel('Email').fill('ada@lab.io');
  await page.getByLabel('Password').fill('correct horse battery');
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await expect(
    page.getByRole('heading', { name: /Connect Research agent to Workspace/ }),
  ).toBeVisible();
  await expect(page.getByLabel('Workspace')).toHaveValue(/.+/);
  await expect(page.getByLabel(/Read and edit/)).toBeChecked();
  await page.getByRole('button', { name: 'Allow' }).click();
  await expect.poll(() => app.answer()?.searchParams.get('state')).toBe('st-1');
  await expect(page.getByText('Connected. You can close this window.')).toBeVisible();
  await app.close();
  const back = app.answer()!;
  expect(back.searchParams.get('iss')).toBe(server.base);

  // The app takes its tokens and works in the workspace, as Ada.
  const tokens = (await (
    await fetch(`${server.base}/oauth/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code: back.searchParams.get('code')!,
        code_verifier: verifier,
        client_id: registered.client_id,
        redirect_uri: CALLBACK,
        resource: `${server.base}/mcp`,
      }),
    })
  ).json()) as { access_token: string; scope: string };
  expect(tokens.scope).toBe('workspace:read workspace:write');
  const client = new Client({ name: 'research-agent', version: '1' });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`${server.base}/mcp`), {
      requestInit: { headers: { authorization: `Bearer ${tokens.access_token}` } },
    }),
  );
  const found = (await client.callTool({ name: 'search', arguments: { query: 'Getting' } }))
    .structuredContent as { results: { id: string; title: string }[] };
  expect(found.results.map((r) => r.title)).toEqual(['Getting started']);
  await client.callTool({
    name: 'create_page',
    arguments: {
      parent_id: found.results[0]!.id,
      parent_type: 'page',
      title: 'Literature review',
      content: '## Sources\n\n- Gripper survey 2026',
    },
  });
  // In Ada's workspace (a sub-page of Getting started): quick find has it.
  await ada.keyboard.press('Control+k');
  await ada.getByLabel('Search pages').fill('Literature');
  await expect(ada.getByTestId('quick-find-result').first()).toContainText('Literature review', {
    timeout: 15_000,
  });
  await ada.keyboard.press('Escape');

  // Settings → AI apps: the address, the app; Disconnect.
  await ada.keyboard.press('Control+,');
  await ada.getByRole('tab', { name: 'Integrations' }).click();
  const panel = ada.getByTestId('ai-apps');
  await expect(panel.getByTestId('ai-apps-url')).toHaveText(`${server.base}/mcp`);
  const row = panel.getByTestId('ai-app');
  await expect(row).toContainText('Research agent');
  await expect(row).toContainText('Robotics lab · Read and edit');
  await row.getByRole('button', { name: 'Disconnect Research agent' }).click();
  await expect(panel.getByTestId('ai-app')).toHaveCount(0);
  await expect(client.callTool({ name: 'search', arguments: { query: '' } })).rejects.toThrow();
  await client.close().catch(() => {});
});
