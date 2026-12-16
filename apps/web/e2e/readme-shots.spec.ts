/**
 * The README's screenshots of AI apps on a server: an app asks to connect (the consent page),
 * writes a page in the person's workspace, and is listed in Settings → AI apps with another one
 * that may only read. Skipped unless asked for (build the web app first):
 *
 *   README_SHOTS=../../docs/images npx playwright test e2e/readme-shots.spec.ts
 */
import { createHash, randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { resolve } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { expect, test, type BrowserContext, type Page } from '@playwright/test';
import { startServer, type TestServer } from './server';

const out = process.env.README_SHOTS ? resolve(process.env.README_SHOTS) : null;
test.skip(!out, 'Only when making the README screenshots (README_SHOTS=<dir>)');

const viewport = { width: 1440, height: 900 };
let server: TestServer;

test.beforeAll(async () => {
  test.setTimeout(120_000);
  if (out) server = await startServer({ SIGNUP: 'open' });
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
  await ada.getByRole('tab', { name: 'AI apps' }).click();
  const panel = ada.getByTestId('ai-apps');
  await expect(panel.getByTestId('ai-app')).toHaveCount(2);
  await shot(ada, 'ai-apps');
  await elsewhere.close();
});
