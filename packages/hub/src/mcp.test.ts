/**
 * AI apps on this computer: an MCP client (as Claude Desktop or Cursor runs it) talks to the
 * stdio bridge, which finds the hub (starting it if need be) and works in the desktop's
 * workspace; the desktop's app sees each change live.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createPage, getPage } from '@workspace/core';
import type { SyncClient } from '@workspace/sync';
import { afterEach, describe, expect, it } from 'vitest';
import { bridgeArgs, runBridge } from './bridge';
import { hubFilePath } from './paths';
import { startHub, type RunningHub } from './server';
import { device } from './test-device';

const dirs: string[] = [];
const hubs: RunningHub[] = [];
const clients: SyncClient[] = [];
const agents: Client[] = [];
afterEach(async () => {
  for (const a of agents.splice(0)) await a.close().catch(() => {});
  for (const c of clients.splice(0)) c.stop();
  for (const h of hubs.splice(0)) await h.close();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const until = async (done: () => boolean | Promise<boolean>, what = 'condition', ms = 10_000) => {
  const start = Date.now();
  while (!(await done())) {
    if (Date.now() - start > ms) throw new Error(`Timed out: ${what}`);
    await new Promise((r) => setTimeout(r, 10));
  }
};

const ROBOTS = '0b5e7c1a-2f4d-4c6e-9a1b-3d5f7e9a1c2b';
type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

async function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'workspace-hub-mcp-'));
  dirs.push(dir);
  const hub = await startHub({ dir, version: 'test', port: 0 });
  hubs.push(hub);
  hub.store.ensureWorkspace('ws1', 'Robotics lab');
  const desktop = device(hub, 'ws1', 'desktop');
  clients.push(desktop.client);
  desktop.client.start();
  await until(() => desktop.client.state.state === 'live', 'desktop live');
  createPage(desktop.doc('workspace'), { id: ROBOTS, title: 'Robots' });
  await until(async () => (await hub.store.docState('ws1', 'workspace')) !== null, 'tree stored');
  return { dir, hub, desktop };
}

/** An agent connected through the bridge (no stdio: an in-memory pair). */
async function agent(dir: string, readOnly = false) {
  const [toBridge, toAgent] = InMemoryTransport.createLinkedPair();
  void runBridge({
    dir,
    workspaceId: 'ws1',
    readOnly,
    spawnHub: () => {
      void startHub({ dir, version: 'test', port: 0 }).then((h) => hubs.push(h));
    },
    transport: toBridge,
  });
  const client = new Client({ name: 'claude-desktop', version: '1' });
  agents.push(client);
  await client.connect(toAgent);
  return client;
}

describe('AI apps on this computer', () => {
  it('stay out until turned on, then work in the workspace, live', async () => {
    const { dir, hub, desktop } = await setup();
    // Off by default: the agent is told how to turn it on.
    await expect(agent(dir)).rejects.toThrow(/turned off/);
    await fetch(`http://127.0.0.1:${hub.port}/hub/agents`, {
      method: 'POST',
      headers: { authorization: `Bearer ${hub.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ enabled: true }),
    });

    const client = await agent(dir);
    const found = (await client.callTool({ name: 'search', arguments: { query: 'Rob' } }))
      .structuredContent as Json;
    expect(found.results).toEqual([
      { id: ROBOTS, title: 'Robots', url: `workspace://page/${ROBOTS}` },
    ]);
    const made = (
      await client.callTool({
        name: 'create_page',
        arguments: {
          parent_id: ROBOTS,
          parent_type: 'page',
          title: 'Bench notes',
          content: '- Calibrate the arm',
        },
      })
    ).structuredContent as Json;
    // On the desktop at once.
    await until(
      () => getPage(desktop.doc('workspace'), made.id as string)?.title === 'Bench notes',
      'the desktop has it',
    );
    const read = (await client.callTool({ name: 'fetch', arguments: { id: made.id } }))
      .structuredContent as Json;
    expect(read.text).toContain('Calibrate the arm');
  });

  it('read-only bridges can’t write; web pages can’t reach it', async () => {
    const { dir, hub } = await setup();
    hub.store.setSetting('agents.enabled', true);
    const client = await agent(dir, true);
    const names = (await client.listTools()).tools.map((t) => t.name);
    expect(names).toContain('fetch');
    expect(names).not.toContain('create_page');
    // Calling one anyway: refused, with the reason.
    await expect(
      client.callTool({
        name: 'create_page',
        arguments: { parent_id: ROBOTS, parent_type: 'page', title: 'x' },
      }),
    ).rejects.toThrow(/may only read/);
    // A browser page (an Origin) is refused, even with the token.
    const page = await fetch(`http://127.0.0.1:${hub.port}/w/ws1/mcp`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${hub.token}`,
        origin: 'https://evil.example',
        'content-type': 'application/json',
      },
      body: '{}',
    });
    expect(page.status).toBe(403);
  });

  it('starts the hub itself when none is running', async () => {
    const { dir, hub } = await setup();
    hub.store.setSetting('agents.enabled', true);
    await hub.close();
    hubs.splice(hubs.indexOf(hub), 1);
    rmSync(hubFilePath(dir), { force: true });
    const client = await agent(dir);
    const found = (await client.callTool({ name: 'search', arguments: { query: 'Robots' } }))
      .structuredContent as Json;
    expect(found.results.map((r: Json) => r.title)).toEqual(['Robots']);
  });

  it('reads its arguments', () => {
    expect(bridgeArgs(['--workspace', 'ws1'])).toEqual({ workspaceId: 'ws1', readOnly: false });
    expect(bridgeArgs(['--read-only', '--workspace', 'a-b_c'])).toEqual({
      workspaceId: 'a-b_c',
      readOnly: true,
    });
    expect(() => bridgeArgs([])).toThrow(/Usage/);
    expect(() => bridgeArgs(['--workspace', '../x'])).toThrow(/Usage/);
  });
});
