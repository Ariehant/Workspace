/**
 * AI apps on this computer: turned on in Settings, an MCP client (as Claude Desktop runs it,
 * from the config Settings shows) starts Workspace's bridge, works in this workspace, and the
 * window shows its page at once. A Read only config can't write.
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

/** The Claude Desktop config Settings shows, started as Claude Desktop would. */
async function connect(window: Page, dataDir: string) {
  const config = JSON.parse(
    (await window.getByTestId('local-agents-config').textContent()) ?? '{}',
  ) as {
    mcpServers: { workspace: { command: string; args: string[]; env: Record<string, string> } };
  };
  const server = config.mcpServers.workspace;
  const client = new Client({ name: 'claude-desktop', version: '1' });
  await client.connect(
    new StdioClientTransport({
      command: server.command,
      args: server.args,
      // The test's own hub folder (a real app uses the default one).
      env: { ...server.env, WORKSPACE_HUB_DIR: join(dataDir, 'hub'), PATH: process.env.PATH ?? '' },
      stderr: 'pipe',
    }),
  );
  return client;
}

test('an AI app on this computer works in the workspace, once allowed', async ({
  launch,
  dataDir,
}) => {
  test.setTimeout(120_000);
  const { window } = await launch();
  const panel = await openPanel(window);
  await expect(panel.getByTestId('local-agents-config')).toHaveCount(0);
  await panel.getByTestId('local-agents-enabled').check();
  const config = panel.getByTestId('local-agents-config');
  await expect(config).toContainText('"ELECTRON_RUN_AS_NODE": "1"');
  await expect(config).toContainText('mcp.js');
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

test('a Read only config can’t change anything; turned off, nothing connects', async ({
  launch,
  dataDir,
}) => {
  test.setTimeout(120_000);
  const { window } = await launch();
  const panel = await openPanel(window);
  await panel.getByTestId('local-agents-enabled').check();
  await panel.getByTestId('local-agents-read-only').check();
  await expect(panel.getByTestId('local-agents-config')).toContainText('--read-only');
  const reader = await connect(window, dataDir);
  try {
    const names = (await reader.listTools()).tools.map((t) => t.name);
    expect(names).toContain('fetch');
    expect(names).not.toContain('create_page');
  } finally {
    await reader.close();
  }
  // Other apps' configs: Claude Code's command, Codex's TOML.
  await panel.getByTestId('local-agents-app').selectOption('claude-code');
  await expect(panel.getByTestId('local-agents-config')).toContainText(
    'claude mcp add workspace -e ELECTRON_RUN_AS_NODE=1 --',
  );
  await panel.getByTestId('local-agents-app').selectOption('codex');
  await expect(panel.getByTestId('local-agents-config')).toContainText('[mcp_servers.workspace]');

  // Off: an app is told so.
  await panel.getByTestId('local-agents-app').selectOption('claude-desktop');
  const configText = await panel.getByTestId('local-agents-config').textContent();
  await panel.getByTestId('local-agents-enabled').uncheck();
  await expect(panel.getByTestId('local-agents-config')).toHaveCount(0);
  const server = (JSON.parse(configText!) as Json).mcpServers.workspace;
  const blocked = new Client({ name: 'claude-desktop', version: '1' });
  await expect(
    blocked.connect(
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
    ),
  ).rejects.toThrow(/turned off/);
  await blocked.close().catch(() => {});
});
