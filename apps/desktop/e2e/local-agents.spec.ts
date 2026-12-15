/**
 * AI apps on this computer: turned on in Settings, an MCP client (as Claude Desktop runs it,
 * from the config Settings shows) starts Workspace's bridge, works in this workspace, and the
 * window shows its page at once. What each app may do is decided by the hub, from how it was
 * set up here: changing it or removing the app takes effect whatever the app's config says.
 */
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import type { Page } from '@playwright/test';
import { expect, test } from './helpers';

type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

async function openPanel(window: Page) {
  await window.keyboard.press('Control+,');
  await window.getByRole('tab', { name: 'AI apps on this computer' }).click();
  return window.getByTestId('local-agents');
}

type Server = { command: string; args: string[]; env: Record<string, string> };

/** The Claude Desktop config Settings shows. */
async function shownConfig(window: Page): Promise<Server> {
  const text = (await window.getByTestId('local-agents-config').textContent()) ?? '{}';
  return (JSON.parse(text) as { mcpServers: { workspace: Server } }).mcpServers.workspace;
}

/** Started as Claude Desktop would. */
async function connect(window: Page, dataDir: string, server?: Server) {
  server ??= await shownConfig(window);
  const client = new Client({ name: 'claude-desktop', version: '1' });
  try {
    await client.connect(
      new StdioClientTransport({
        command: server.command,
        args: server.args,
        // The test's own hub folder (a real app uses the default one).
        env: {
          ...server.env,
          WORKSPACE_HUB_DIR: join(dataDir, 'hub'),
          PATH: process.env.PATH ?? '',
        },
        stderr: 'pipe',
      }),
    );
  } catch (error) {
    await client.close().catch(() => {});
    throw error;
  }
  return client;
}

test('an AI app on this computer works in the workspace, once allowed and set up', async ({
  launch,
  dataDir,
}) => {
  test.setTimeout(120_000);
  const { window } = await launch();
  const panel = await openPanel(window);
  await expect(panel.getByTestId('local-agents-add')).toHaveCount(0);
  await panel.getByTestId('local-agents-enabled').check();
  await panel.getByTestId('local-agents-access').selectOption('write');
  await panel.getByTestId('local-agents-add').click();
  await expect(panel.getByTestId('local-agents-client')).toHaveCount(1);
  const config = panel.getByTestId('local-agents-config');
  await expect(config).toContainText('"ELECTRON_RUN_AS_NODE": "1"');
  await expect(config).toContainText('mcp.js');
  await expect(config).toContainText('--client');
  const client = await connect(window, dataDir);
  try {
    const found = (await client.callTool({ name: 'search', arguments: { query: 'Getting' } }))
      .structuredContent as Json;
    expect(found.results.map((r: Json) => r.title)).toEqual(['Getting started']);
    await client.callTool({
      name: 'create_page',
      arguments: {
        parent_id: found.results[0].id,
        parent_type: 'page',
        title: 'Agent notes',
        content: 'Written by an AI app on this computer.',
      },
    });
    await window.keyboard.press('Escape');
    await window.keyboard.press('Control+k');
    await window.getByLabel('Search pages').fill('Agent notes');
    await expect(window.getByTestId('quick-find-result').first()).toContainText('Agent notes', {
      timeout: 15_000,
    });
  } finally {
    await client.close();
  }
});

test('the hub decides what an app may do; removed or turned off, it can’t connect', async ({
  launch,
  dataDir,
}) => {
  test.setTimeout(120_000);
  const { window } = await launch();
  const panel = await openPanel(window);
  await panel.getByTestId('local-agents-enabled').check();
  // Read only is the default.
  await panel.getByTestId('local-agents-add').click();
  const row = panel.getByTestId('local-agents-client');
  await expect(row).toHaveCount(1);
  await expect(row.getByLabel('The app may')).toHaveValue('read');
  const server = await shownConfig(window);
  const tools = async () => {
    const client = await connect(window, dataDir, server);
    try {
      return (await client.listTools()).tools.map((t) => t.name);
    } finally {
      await client.close();
    }
  };
  expect(await tools()).toContain('fetch');
  expect(await tools()).not.toContain('create_page');

  // Read and edit, chosen here: the same config can now write.
  await row.getByLabel('The app may').selectOption('write');
  await expect(row.getByLabel('The app may')).toHaveValue('write');
  expect(await tools()).toContain('create_page');

  // Other apps' setups: Claude Code's command, Codex's TOML.
  await panel.getByTestId('local-agents-app').selectOption('claude-code');
  await expect(panel.getByTestId('local-agents-config')).toContainText(
    'claude mcp add workspace -e ELECTRON_RUN_AS_NODE=1 --',
  );
  await panel.getByTestId('local-agents-app').selectOption('codex');
  await expect(panel.getByTestId('local-agents-config')).toContainText('[mcp_servers.workspace]');

  // Removed: its config stops working.
  await row.getByRole('button', { name: /^Remove/ }).click();
  await expect(row).toHaveCount(0);
  await expect(connect(window, dataDir, server)).rejects.toThrow(/isn’t set up/);

  // Turned off: even an app that's set up is told so.
  await panel.getByTestId('local-agents-app').selectOption('claude-desktop');
  await panel.getByTestId('local-agents-add').click();
  const another = await shownConfig(window);
  await panel.getByTestId('local-agents-enabled').uncheck();
  await expect(panel.getByTestId('local-agents-add')).toHaveCount(0);
  await expect(connect(window, dataDir, another)).rejects.toThrow(/turned off/);
});
