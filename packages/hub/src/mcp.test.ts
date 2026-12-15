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

/** Set an app up, as Settings → AI apps on this computer does (through the hub's API). */
async function setUp(hub: RunningHub, access: 'read' | 'write', workspaceId = 'ws1') {
  const res = await fetch(`http://127.0.0.1:${hub.port}/hub/agents/clients`, {
    method: 'POST',
    headers: { authorization: `Bearer ${hub.token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'Claude Desktop', workspaceId, access }),
  });
  expect(res.status).toBe(201);
  return ((await res.json()) as Json).id as string;
}

/** An agent connected through the bridge (no stdio: an in-memory pair). */
async function agent(dir: string, clientId: string) {
  const [toBridge, toAgent] = InMemoryTransport.createLinkedPair();
  void runBridge({
    dir,
    workspaceId: 'ws1',
    clientId,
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
    const id = await setUp(hub, 'write');
    // Off by default: the agent is told how to turn it on.
    await expect(agent(dir, id)).rejects.toThrow(/turned off/);
    await fetch(`http://127.0.0.1:${hub.port}/hub/agents`, {
      method: 'POST',
      headers: { authorization: `Bearer ${hub.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ enabled: true }),
    });

    const client = await agent(dir, id);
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

  it('the hub decides what each app may do, from how it was set up', async () => {
    const { dir, hub } = await setup();
    hub.store.setSetting('agents.enabled', true);
    const id = await setUp(hub, 'read');
    const client = await agent(dir, id);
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

    // Asking the hub directly, without saying which app: refused, whatever else it sends.
    const post = (headers: Record<string, string>) =>
      fetch(`http://127.0.0.1:${hub.port}/w/ws1/mcp`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${hub.token}`,
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          ...headers,
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
      });
    expect((await post({})).status).toBe(403);
    expect((await post({ 'x-workspace-agent': 'made-up-id-0123456789' })).status).toBe(403);
    expect((await post({ 'x-workspace-access': 'write' })).status).toBe(403);
    expect((await post({ 'x-workspace-agent': id })).status).toBe(200);

    // Read and edit, once the person says so (a new connection gets the new tools).
    await fetch(`http://127.0.0.1:${hub.port}/hub/agents/clients/${id}`, {
      method: 'POST',
      headers: { authorization: `Bearer ${hub.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ access: 'write' }),
    });
    const editor = await agent(dir, id);
    expect((await editor.listTools()).tools.map((t) => t.name)).toContain('create_page');

    // Removed: it can't connect any more. Set up for another workspace: not this one.
    await fetch(`http://127.0.0.1:${hub.port}/hub/agents/clients/${id}`, {
      method: 'DELETE',
      headers: { authorization: `Bearer ${hub.token}` },
    });
    await expect(agent(dir, id)).rejects.toThrow(/isn’t set up/);
    hub.store.ensureWorkspace('ws2', 'Other');
    await expect(agent(dir, await setUp(hub, 'write', 'ws2'))).rejects.toThrow(/isn’t set up/);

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

  it('a workspace synced with a server shows only what the server gave', async () => {
    const { dir, hub } = await setup();
    hub.store.setSetting('agents.enabled', true);
    const client = await agent(dir, await setUp(hub, 'read'));
    const search = async () =>
      (
        (await client.callTool({ name: 'search', arguments: { query: 'Rob' } }))
          .structuredContent as Json
      ).results as Json[];
    // Never synced with a server: all the person's own.
    expect(await search()).toHaveLength(1);
    // Linked, before the server has said anything (or when it gives no scopes): nothing.
    hub.store.setUpstream('ws1', 'https://workspace.example');
    expect(await search()).toEqual([]);
  });

  it('starts the hub itself when none is running', async () => {
    const { dir, hub } = await setup();
    hub.store.setSetting('agents.enabled', true);
    const id = await setUp(hub, 'read');
    await hub.close();
    hubs.splice(hubs.indexOf(hub), 1);
    rmSync(hubFilePath(dir), { force: true });
    const client = await agent(dir, id);
    const found = (await client.callTool({ name: 'search', arguments: { query: 'Robots' } }))
      .structuredContent as Json;
    expect(found.results.map((r: Json) => r.title)).toEqual(['Robots']);
  });

  it('reads its arguments', () => {
    const client = 'k7Qx2mN9pL4vR8sT1wY6zB3c';
    expect(bridgeArgs(['--workspace', 'ws1', '--client', client])).toEqual({
      workspaceId: 'ws1',
      clientId: client,
    });
    expect(() => bridgeArgs([])).toThrow(/Usage/);
    // An app set up before apps had their own ids is told to set up again.
    expect(() => bridgeArgs(['--workspace', 'ws1', '--read-only'])).toThrow(/Usage/);
    expect(() => bridgeArgs(['--workspace', '../x', '--client', client])).toThrow(/Usage/);
  });
});
