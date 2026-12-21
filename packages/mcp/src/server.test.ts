/**
 * The MCP tools against an in-memory workspace, through the SDK's own client over Streamable
 * HTTP (requests handed to `handleMcpRequest` directly): what an agent sees and can do.
 */
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import {
  ApiView,
  RouteTable,
  databaseRoutes,
  pageRoutes,
  searchRoutes,
  userRoutes,
  type ApiAccess,
  type ApiClient,
  type ApiHost,
} from '@workspace/api-core';
import { blockRoutes, commentRoutes, markdownRoutes } from '@workspace/api-core/content';
import { addAiContext, createPage, pageUrl } from '@workspace/core';
import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { callsWriteTool, handleMcpRequest, type ConnectedContent, type McpContext } from './server';

const ROBOTS = '0b5e7c1a-2f4d-4c6e-9a1b-3d5f7e9a1c2b';

function workspace() {
  const docs = new Map<string, Y.Doc>();
  const docOf = (id: string) => {
    let doc = docs.get(id);
    if (!doc) docs.set(id, (doc = new Y.Doc()));
    return doc;
  };
  createPage(docOf('workspace'), { id: ROBOTS, title: 'Robots' });
  const host: ApiHost = {
    docState: async (_ws, id) => (docs.has(id) ? Y.encodeStateAsUpdate(docs.get(id)!) : null),
    edit: async (_ws, id, _user, change) => change(docOf(id)),
    locateRow: async () => null,
    links: async () => ({
      fileUrl: (id) => ({ url: `file:${id}`, expiry_time: new Date().toISOString() }),
      pageUrl: (id) => pageUrl(id),
    }),
    workspaceName: async () => 'Lab',
    people: async () => [{ id: 'u1', name: 'Ada', avatar: null, email: null }],
    bots: async () => [],
  };
  const access: ApiAccess = {
    roles: () => new Map([['s', 'full']]),
    scope: (id) => (id === 's' ? { id: 's', treeDoc: 'workspace' } : undefined),
    placementOf: () => undefined,
    databaseOfRow: () => undefined,
    isMember: (id) => id === 'u1',
  };
  const routes = new RouteTable();
  for (const add of [
    userRoutes,
    pageRoutes,
    databaseRoutes,
    searchRoutes,
    markdownRoutes,
    commentRoutes,
    blockRoutes,
  ])
    add(routes.router);
  return { docs, host, access, routes };
}

async function connect(
  canWrite: boolean,
  readConnected?: (ids: string[]) => Promise<ConnectedContent[]>,
) {
  const w = workspace();
  const person: ApiClient = {
    id: 'u1',
    workspaceId: 'ws',
    name: 'Ada',
    icon: null,
    capabilities: {
      readContent: true,
      updateContent: canWrite,
      insertContent: canWrite,
      readComments: true,
      insertComments: canWrite,
      userInfo: 'noEmail',
    },
  };
  const ctx = async (): Promise<McpContext> => {
    const view = new ApiView(w.host, person, '2022-06-28', w.access);
    await view.prepare();
    return { view, routes: w.routes, canWrite, readConnected };
  };
  const client = new Client({ name: 'test-agent', version: '1' });
  const requests: string[] = [];
  const transport = new StreamableHTTPClientTransport(new URL('http://workspace.test/mcp'), {
    fetch: async (url, init) => {
      requests.push(init?.method ?? 'GET');
      return handleMcpRequest(new Request(url, init), await ctx(), {
        name: 'workspace',
        version: '1',
      });
    },
  });
  await client.connect(transport);
  /** A `/v1` call as the person (for setting things up). */
  const v1 = async (method: string, path: string, body?: unknown) => {
    const { view } = await ctx();
    const found = w.routes.match(method, path)!;
    return found.handler({ api: view, params: found.params, query: {}, body });
  };
  return { client, v1, requests, ctx, ...w };
}

const structured = (result: unknown) =>
  (result as { structuredContent: Record<string, any> }).structuredContent; // eslint-disable-line @typescript-eslint/no-explicit-any

describe('Workspace over MCP', () => {
  it('offers the tools, and tells agents what Workspace is', async () => {
    const { client } = await connect(true);
    expect(client.getInstructions()).toMatch(/notes and databases app/);
    const names = (await client.listTools()).tools.map((t) => t.name).sort();
    expect(names).toEqual(
      [
        'add_comment',
        'append_content',
        'create_page',
        'fetch',
        'get_ai_context',
        'get_database',
        'get_page',
        'list_pages',
        'list_users',
        'query_database',
        'replace_content',
        'search',
        'update_page',
      ].sort(),
    );
    const tools = (await client.listTools()).tools;
    expect(tools.find((t) => t.name === 'search')!.annotations?.readOnlyHint).toBe(true);
    expect(tools.find((t) => t.name === 'replace_content')!.annotations?.destructiveHint).toBe(
      true,
    );
  });

  it('offers no stream of server messages, so the client doesn’t keep asking for one', async () => {
    const { client, requests, ctx } = await connect(false);
    const res = await handleMcpRequest(
      new Request('http://workspace.test/mcp', {
        method: 'GET',
        headers: { accept: 'text/event-stream' },
      }),
      await ctx(),
      { name: 'workspace', version: '1' },
    );
    expect(res.status).toBe(405);
    expect(res.headers.get('allow')).toBe('POST, DELETE');
    // The client tried once, after initializing; a stream that ended had it retry each second.
    await new Promise((r) => setTimeout(r, 1500));
    expect(requests.filter((m) => m === 'GET')).toHaveLength(1);
    expect((await client.listTools()).tools.length).toBeGreaterThan(0);
  });

  it('searches, writes and reads back: pages, a database and its rows', async () => {
    const { client, v1 } = await connect(true);
    const found = structured(
      await client.callTool({ name: 'search', arguments: { query: 'Rob' } }),
    );
    expect(found.results).toEqual([
      { id: ROBOTS, title: 'Robots', url: `workspace://page/${ROBOTS}` },
    ]);

    // A sub-page with content.
    const made = structured(
      await client.callTool({
        name: 'create_page',
        arguments: {
          parent_id: ROBOTS,
          parent_type: 'page',
          title: 'Gripper notes',
          content: '## Plan\n\n- [ ] Order servos\n- Torque **2 Nm**',
        },
      }),
    );
    const doc = structured(await client.callTool({ name: 'fetch', arguments: { id: made.id } }));
    expect(doc).toMatchObject({ id: made.id, title: 'Gripper notes' });
    expect(doc.text).toContain('# Gripper notes');
    expect(doc.text).toContain('Order servos');
    expect(doc.text).toContain('**2 Nm**');

    await client.callTool({
      name: 'append_content',
      arguments: { id: made.id, markdown: 'Ordered on Monday.' },
    });
    const again = structured(await client.callTool({ name: 'fetch', arguments: { id: made.id } }));
    expect(again.text).toMatch(/Order servos[\s\S]*Ordered on Monday\./);
    await client.callTool({ name: 'update_page', arguments: { id: made.id, title: 'Gripper' } });
    expect(
      structured(await client.callTool({ name: 'fetch', arguments: { id: made.id } })).title,
    ).toBe('Gripper');

    // A database (made through the API, as Workspace would): rows added, queried and read.
    const builds = (await v1('POST', '/databases', {
      parent: { page_id: ROBOTS },
      title: [{ text: { content: 'Builds' } }],
      properties: { Name: { title: {} }, When: { date: {} } },
    })) as { id: string };
    const schema = structured(
      await client.callTool({ name: 'get_database', arguments: { id: builds.id } }),
    );
    expect(schema.properties.When.type).toBe('date');
    const row = structured(
      await client.callTool({
        name: 'create_page',
        arguments: {
          parent_id: builds.id,
          parent_type: 'database',
          title: 'Arm v1',
          properties: { When: { date: { start: '2026-12-15' } } },
        },
      }),
    );
    expect(row.title).toBe('Arm v1');
    const rows = structured(
      await client.callTool({
        name: 'query_database',
        arguments: { id: builds.id, filter: { property: 'When', date: { after: '2026-12-01' } } },
      }),
    );
    expect(rows.results.map((r: { id: string }) => r.id)).toEqual([row.id]);
    const db = structured(await client.callTool({ name: 'fetch', arguments: { id: builds.id } }));
    expect(db.metadata.object).toBe('database');
    expect(db.text).toContain('**When** (date)');
    expect(db.text).toContain(`Arm v1 (id ${row.id}) — When: 2026-12-15`);
    // A comment on the row.
    const comment = await client.callTool({
      name: 'add_comment',
      arguments: { page_id: row.id, text: 'Ship it' },
    });
    expect(comment.isError).toBeFalsy();

    // Browsing level by level: the top, a page's sub-pages and databases, a database's rows.
    const list = async (page_id?: string) =>
      structured(
        await client.callTool({ name: 'list_pages', arguments: page_id ? { page_id } : {} }),
      ).pages as { id: string; title: string; kind: string }[];
    expect((await list()).map((p) => p.id)).toContain(ROBOTS);
    expect((await list()).map((p) => p.id)).not.toContain(made.id);
    expect(await list(ROBOTS)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: made.id, title: 'Gripper', kind: 'page' }),
        expect.objectContaining({ id: builds.id, title: 'Builds', kind: 'database' }),
      ]),
    );
    expect(await list(builds.id)).toEqual([
      expect.objectContaining({ id: row.id, title: 'Arm v1', kind: 'row' }),
    ]);
  });

  it('read-only connections get no write tools, and the host can tell a write call', async () => {
    const { client } = await connect(false);
    const names = (await client.listTools()).tools.map((t) => t.name);
    expect(names).toContain('fetch');
    expect(names).not.toContain('create_page');
    expect(
      callsWriteTool({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'create_page' },
      }),
    ).toBe(true);
    expect(callsWriteTool([{ method: 'tools/call', params: { name: 'fetch' } }])).toBe(false);
    expect(callsWriteTool({ method: 'tools/list' })).toBe(false);
  });

  it('turns API errors into tool errors the agent can read', async () => {
    const { client } = await connect(true);
    const res = await client.callTool({
      name: 'fetch',
      arguments: { id: '1d5e7c1a-2f4d-4c6e-9a1b-3d5f7e9a1c2b' },
    });
    expect(res.isError).toBe(true);
    expect(JSON.stringify(res.content)).toMatch(/Could not find/);
  });

  it('reads a page’s AI context with the person’s own connections, or lists it', async () => {
    const asked: string[][] = [];
    const { client, docs } = await connect(false, async (ids) => {
      asked.push(ids);
      return [{ id: 'ref-1', text: 'Fix the gripper torque limit.' }];
    });
    const content = new Y.Doc();
    docs.set(ROBOTS, content);
    addAiContext(content, {
      id: 'ref-1',
      app: 'GitHub',
      catalogKey: 'github',
      type: 'issue',
      title: 'Gripper overheats',
      subtitle: 'GitHub issue · lab/arm #12',
      url: 'https://github.com/lab/arm/issues/12',
      path: ['GitHub', 'arm', 'Issues', 'Gripper overheats'],
      parent: 'arm',
    });
    addAiContext(content, {
      id: 'ref-2',
      app: 'Gmail',
      catalogKey: 'gmail',
      type: 'email',
      title: 'Torque specs',
      subtitle: 'Email',
      url: null,
    });

    const page = structured(await client.callTool({ name: 'get_page', arguments: { id: ROBOTS } }));
    expect(page.ai_context.map((e: { title: string }) => e.title)).toEqual([
      'Gripper overheats',
      'Torque specs',
    ]);
    // The server's opaque ids stay with the server.
    expect(JSON.stringify(page.ai_context)).not.toContain('ref-1');

    const read = structured(
      await client.callTool({ name: 'get_ai_context', arguments: { id: ROBOTS } }),
    );
    expect(asked).toEqual([['ref-1', 'ref-2']]);
    expect(read.items[0]).toMatchObject({
      app: 'GitHub',
      title: 'Gripper overheats',
      // Where it is in its app (drilled to).
      path: 'GitHub › arm › Issues › Gripper overheats',
      text: 'Fix the gripper torque limit.',
    });
    expect(read.items[1].path).toBeUndefined();
    expect(read.items[1]).toMatchObject({ title: 'Torque specs', text: null });
    expect(read.items[1].note).toMatch(/Not readable/);
    expect(JSON.stringify(read)).not.toContain('ref-');

    // Without the server (an integration token, or the hub alone): what they are, no contents.
    const alone = await connect(false);
    alone.docs.set(ROBOTS, content);
    const listed = structured(
      await alone.client.callTool({ name: 'get_ai_context', arguments: { id: ROBOTS } }),
    );
    expect(listed.items).toHaveLength(2);
    expect(listed.items[0].text).toBeNull();
    expect(listed.items[0].note).toMatch(/lists them only/);
  });
});
