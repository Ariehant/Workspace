/**
 * Workspace for AI agents, over the Model Context Protocol: one MCP server whatever the
 * agent (ChatGPT, Claude, Gemini, Grok, local coding agents), whose tools call the `/v1`
 * API's handlers (`@workspace/api-core`) in process, as the person (or computer) the host
 * says. No data logic of its own: what an agent may see and change is what that view may.
 *
 * `search` and `fetch` follow ChatGPT's connector contract (deep research and citations);
 * the rest read and change pages, databases, rows and comments.
 */
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { ApiError } from '@workspace/api-model';
import type { ApiView, RouteTable } from '@workspace/api-core';
import { readAiContext, type AiContextEntry } from '@workspace/core';
import { z } from 'zod';

export interface McpContext {
  /** Who the agent acts as, and with what access. */
  view: ApiView;
  /** The `/v1` routes the tools call (the host registers the ones it serves). */
  routes: RouteTable;
  /** Whether this connection may change things (else only the read tools exist). */
  canWrite: boolean;
  /**
   * Read what a page pins as AI context from the connected apps (by the server's ids), as
   * the person behind this connection, with their own connections (and logged for them).
   * Absent (an integration's token, or the hub without a server): only what the things are.
   */
  readConnected?: (ids: string[]) => Promise<ConnectedContent[]>;
}

/** One thing's contents from a connected app, for `get_ai_context`. */
export interface ConnectedContent {
  /** The id it was asked for. */
  id: string;
  text: string | null;
  error?: string;
}

export interface McpInfo {
  name: string;
  version: string;
}

/** What agents are told about Workspace when they connect. */
export const INSTRUCTIONS = [
  'Workspace is a notes and databases app (like Notion). A workspace has pages; a page can hold',
  'sub-pages and content (text, lists, to-dos, tables). A database is a page holding rows; each row',
  'is a page with properties (title, dates, selects, people, ...) and its own content.',
  'Find things with `search`, then read them with `fetch` (a page as Markdown, or a database with',
  'its properties and rows). Use `query_database` to filter and sort rows. Ids come from `search`,',
  '`fetch` and `query_database`. A page may pin things from its author’s other apps (GitHub,',
  'Google Drive, Notion, mail) for you to read with it: `get_ai_context`. You act as the person',
  'who connected you, with their access.',
].join(' ');

type Json = Record<string, unknown>;

/** The tools that change things: only on connections that may write. */
export const WRITE_TOOLS: ReadonlySet<string> = new Set([
  'create_page',
  'update_page',
  'append_content',
  'replace_content',
  'add_comment',
]);

/**
 * Whether a JSON-RPC body (one message or a batch) calls a write tool: the host answers
 * those with 403 `insufficient_scope` on a read-only connection, so the agent can ask
 * for more.
 */
export function callsWriteTool(body: unknown): boolean {
  const messages = Array.isArray(body) ? body : [body];
  return messages.some((m) => {
    const message = m as { method?: unknown; params?: { name?: unknown } } | null;
    return (
      message?.method === 'tools/call' &&
      typeof message.params?.name === 'string' &&
      WRITE_TOOLS.has(message.params.name)
    );
  });
}

/** A tool's result: the value as structured content and as JSON text (for every client). */
const ok = (value: Json): CallToolResult => ({
  structuredContent: value,
  content: [{ type: 'text', text: JSON.stringify(value) }],
});

const failed = (message: string): CallToolResult => ({
  isError: true,
  content: [{ type: 'text', text: message }],
});

/** The plain text of a rich text array (titles, text properties). */
const plain = (value: unknown): string =>
  Array.isArray(value)
    ? value.map((t) => ((t as { plain_text?: string }).plain_text ?? '') as string).join('')
    : '';

/** A page's (or row's) title: its property of type `title`. */
export function titleOf(object: Json): string {
  if (object.object === 'database') return plain(object.title);
  const properties = (object.properties ?? {}) as Record<string, Json>;
  for (const value of Object.values(properties)) {
    if (value.type === 'title') return plain(value.title);
  }
  return '';
}

/** The name of a page's (or a database's) title property. */
function titlePropertyOf(object: Json): string | null {
  const properties = (object.properties ?? {}) as Record<string, Json>;
  for (const [name, value] of Object.entries(properties)) {
    if (value.type === 'title') return name;
  }
  return null;
}

/** A property value, read for people (dates, selects, numbers, people, ...). */
function readable(value: Json): string {
  const type = value.type as string;
  const v = value[type] as unknown;
  if (v === null || v === undefined) return '';
  switch (type) {
    case 'title':
    case 'rich_text':
      return plain(v);
    case 'date': {
      const d = v as { start: string; end: string | null };
      return d.end ? `${d.start} → ${d.end}` : d.start;
    }
    case 'select':
    case 'status':
      return (v as { name?: string }).name ?? '';
    case 'multi_select':
      return (v as { name: string }[]).map((o) => o.name).join(', ');
    case 'people':
      return (v as { name?: string; id: string }[]).map((p) => p.name ?? p.id).join(', ');
    case 'relation':
      return (v as { id: string }[]).map((r) => r.id).join(', ');
    case 'checkbox':
      return v ? 'yes' : 'no';
    case 'formula': {
      const f = v as Json;
      return String(f[f.type as string] ?? '');
    }
    case 'files':
      return (v as { name: string }[]).map((f) => f.name).join(', ');
    default:
      return typeof v === 'object' ? JSON.stringify(v) : String(v);
  }
}

export function createMcpServer(ctx: McpContext, info: McpInfo): McpServer {
  const server = new McpServer(
    { name: info.name, version: info.version },
    { instructions: INSTRUCTIONS, capabilities: { tools: {} } },
  );

  /** Call a `/v1` route in process, as the view. */
  const call = async <T = Json>(
    method: string,
    path: string,
    body?: unknown,
    query: Record<string, unknown> = {},
  ): Promise<T> => {
    const found = ctx.routes.match(method, path);
    if (!found) throw new ApiError('invalid_request_url', `This host can't ${method} ${path}.`);
    await ctx.view.loadUploads(body);
    return (await found.handler({ api: ctx.view, params: found.params, query, body })) as T;
  };

  /** Run a tool body; API errors become tool errors the agent can read and act on. */
  const run =
    <A>(body: (args: A) => Promise<Json>) =>
    async (args: A): Promise<CallToolResult> => {
      try {
        return ok(await body(args));
      } catch (error) {
        if (error instanceof ApiError) return failed(error.message);
        throw error;
      }
    };

  const id = z.string().min(1).max(100).describe('A page, database or row id');

  // --- Reading ------------------------------------------------------------------------

  server.registerTool(
    'search',
    {
      title: 'Search Workspace',
      description:
        'Search the pages, databases and rows you can see by title. Returns ids, titles and links; read one with `fetch`. An empty query lists recent items.',
      inputSchema: {
        query: z.string().max(500).describe('Words in the title'),
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    run(async ({ query }: { query: string }) => {
      const found = await call<{ results: Json[] }>('POST', '/search', { query, page_size: 25 });
      return {
        results: found.results.map((r) => ({
          id: r.id as string,
          title: titleOf(r) || 'Untitled',
          url: (r.url as string) ?? '',
        })),
      };
    }),
  );

  server.registerTool(
    'fetch',
    {
      title: 'Read a page or database',
      description:
        'Read a page or row (its properties and content, as Markdown) or a database (its properties and first rows), by the id from `search`.',
      inputSchema: { id },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    run(async ({ id }: { id: string }) => {
      let page: Json;
      try {
        page = await call('GET', `/pages/${encodeURIComponent(id)}`);
      } catch (error) {
        // A database: its schema and rows instead.
        if (error instanceof ApiError && /is a database/.test(error.message)) {
          return fetchDatabase(id);
        }
        throw error;
      }
      const properties = (page.properties ?? {}) as Record<string, Json>;
      const lines = Object.entries(properties)
        .filter(([, v]) => v.type !== 'title')
        .map(([name, v]) => [name, readable(v)])
        .filter(([, v]) => v !== '')
        .map(([name, v]) => `- **${name}:** ${v}`);
      const { markdown } = await call<{ markdown: string }>(
        'GET',
        `/pages/${encodeURIComponent(id)}/markdown`,
      );
      const title = titleOf(page) || 'Untitled';
      const text = [`# ${title}`, lines.join('\n'), markdown].filter(Boolean).join('\n\n');
      return {
        id,
        title,
        text,
        url: (page.url as string) ?? '',
        metadata: {
          object: 'page',
          parent: page.parent,
          last_edited_time: page.last_edited_time,
          in_trash: page.in_trash ?? false,
        },
      };
    }),
  );

  server.registerTool(
    'list_pages',
    {
      title: 'List pages',
      description:
        'Browse the workspace: with no page_id, its top-level pages and databases; with a page’s id, its sub-pages and databases; with a database’s id, its rows. Read one with `fetch`.',
      inputSchema: {
        page_id: id.optional().describe('A page or database to list inside; none for the top'),
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    run(async ({ page_id }: { page_id?: string }) => {
      const kindOf = (o: Json) =>
        o.object === 'database' || o.object === 'data_source'
          ? 'database'
          : (o.parent as Json | undefined)?.type === 'database_id'
            ? 'row'
            : 'page';
      const entry = (o: Json, kind: string, title: string) => ({
        id: o.id as string,
        title: title || 'Untitled',
        kind,
        url: (o.url as string) ?? '',
      });
      if (!page_id) {
        const found = await call<{ results: Json[] }>('POST', '/search', {
          query: '',
          page_size: 100,
        });
        return {
          pages: found.results
            .filter((r) => (r.parent as Json | undefined)?.type === 'workspace')
            .map((r) => entry(r, kindOf(r), titleOf(r))),
        };
      }
      const block = await call<Json>('GET', `/blocks/${encodeURIComponent(page_id)}`);
      if (block.type === 'child_database') {
        const rows = await call<{ results: Json[] }>(
          'POST',
          `/databases/${encodeURIComponent(page_id)}/query`,
          { page_size: 100 },
        );
        return { pages: rows.results.map((r) => entry(r, 'row', titleOf(r))) };
      }
      const children = await call<{ results: Json[] }>(
        'GET',
        `/blocks/${encodeURIComponent(page_id)}/children`,
        undefined,
        { page_size: '100' },
      );
      return {
        pages: children.results
          .filter((b) => b.type === 'child_page' || b.type === 'child_database')
          .map((b) =>
            entry(
              b,
              b.type === 'child_database' ? 'database' : 'page',
              ((b[b.type as string] as Json | undefined)?.title as string) ?? '',
            ),
          ),
      };
    }),
  );

  async function fetchDatabase(id: string): Promise<Json> {
    const database = await call<Json>('GET', `/databases/${encodeURIComponent(id)}`);
    const rows = await call<{ results: Json[]; has_more: boolean }>(
      'POST',
      `/databases/${encodeURIComponent(id)}/query`,
      { page_size: 50 },
    );
    const properties = (database.properties ?? {}) as Record<string, Json>;
    const schema = Object.entries(properties).map(
      ([name, p]) => `- **${name}** (${p.type as string})`,
    );
    const listed = rows.results.map((row) => {
      const values = Object.entries((row.properties ?? {}) as Record<string, Json>)
        .filter(([, v]) => v.type !== 'title')
        .map(([name, v]) => [name, readable(v)])
        .filter(([, v]) => v !== '')
        .map(([name, v]) => `${name}: ${v}`);
      return `- ${titleOf(row) || 'Untitled'} (id ${row.id as string})${values.length ? ` — ${values.join('; ')}` : ''}`;
    });
    const title = titleOf(database) || 'Untitled';
    const text = [
      `# ${title} (database)`,
      `## Properties\n${schema.join('\n')}`,
      `## Rows${rows.has_more ? ' (the first 50; use query_database for the rest)' : ''}\n${listed.join('\n') || '(none)'}`,
    ].join('\n\n');
    return {
      id,
      title,
      text,
      url: (database.url as string) ?? '',
      metadata: { object: 'database', parent: database.parent, rows: rows.results.length },
    };
  }

  server.registerTool(
    'get_page',
    {
      title: 'Get a page’s properties',
      description:
        'A page or row as the Workspace API returns it (Notion’s shape): its properties with their types and values, parent and dates. Use `fetch` for its content.',
      inputSchema: { id },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    run(async ({ id }: { id: string }) => {
      const page = await call<Json>('GET', `/pages/${encodeURIComponent(id)}`);
      const pinned = await pinnedContext(id);
      return pinned.length ? { ...page, ai_context: pinned.map(describe) } : page;
    }),
  );

  /** What a page pins as AI context (the page must be one the view reads). */
  async function pinnedContext(id: string): Promise<AiContextEntry[]> {
    const found = await ctx.view.locate(id);
    if (found.kind === 'database') return [];
    const doc = await ctx.view.doc(found.id);
    return doc ? readAiContext(doc) : [];
  }

  const describe = (e: AiContextEntry) => ({
    app: e.app,
    type: e.type,
    title: e.title,
    subtitle: e.subtitle,
    url: e.url,
    // Where it is in its app (a branch, a folder, a label), from the app down.
    ...(e.path?.length && { path: e.path.join(' › ') }),
  });

  server.registerTool(
    'get_ai_context',
    {
      title: 'Read a page’s AI context',
      description:
        'The things the page’s author pinned for AI to read with it (issues, documents, emails from their connected apps such as GitHub, Google Drive, Notion or Gmail), with their contents as text where you may read them. Read the page itself with `fetch`.',
      inputSchema: { id },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    run(async ({ id }: { id: string }) => {
      const pinned = await pinnedContext(id);
      if (pinned.length === 0) return { id, items: [] };
      const read = ctx.readConnected ? await ctx.readConnected(pinned.map((e) => e.id)) : null;
      const byId = new Map((read ?? []).map((r) => [r.id, r]));
      return {
        id,
        items: pinned.map((e) => {
          const content = byId.get(e.id);
          return {
            ...describe(e),
            text: content?.text ?? null,
            ...(read === null
              ? {
                  note: 'Contents are read through the Workspace server; this connection lists them only.',
                }
              : content?.error || !content
                ? { note: content?.error ?? 'Not readable with your connections.' }
                : {}),
          };
        }),
      };
    }),
  );

  server.registerTool(
    'get_database',
    {
      title: 'Get a database’s schema',
      description:
        'A database’s properties (names, types, select options) and its views, to write filters for `query_database` and values for `create_page`.',
      inputSchema: { id },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    run(async ({ id }: { id: string }) => {
      const database = await call<Json>('GET', `/databases/${encodeURIComponent(id)}`);
      const views = await call<Json>('GET', `/databases/${encodeURIComponent(id)}/views`).catch(
        () => ({ results: [] }),
      );
      return { ...database, views: (views.results as unknown[]) ?? [] };
    }),
  );

  server.registerTool(
    'query_database',
    {
      title: 'Query a database',
      description:
        'Rows of a database, filtered and sorted in the Notion API’s format, e.g. filter {"property":"Status","status":{"equals":"Done"}} and sorts [{"property":"Due","direction":"ascending"}]. Pages through with start_cursor.',
      inputSchema: {
        id,
        filter: z
          .record(z.string(), z.unknown())
          .optional()
          .describe('A Notion database filter object'),
        sorts: z
          .array(z.record(z.string(), z.unknown()))
          .optional()
          .describe('Notion sort objects'),
        page_size: z.number().int().min(1).max(100).optional(),
        start_cursor: z.string().max(200).optional(),
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    run(
      ({
        id,
        ...body
      }: {
        id: string;
        filter?: Json;
        sorts?: Json[];
        page_size?: number;
        start_cursor?: string;
      }) =>
        call('POST', `/databases/${encodeURIComponent(id)}/query`, {
          ...body,
          page_size: body.page_size ?? 50,
        }),
    ),
  );

  server.registerTool(
    'list_users',
    {
      title: 'List people',
      description: 'The workspace’s people (ids and names), for people properties and mentions.',
      inputSchema: {},
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    run(() => call('GET', '/users', undefined, { page_size: '100' })),
  );

  if (!ctx.canWrite) return server;

  // --- Changing -----------------------------------------------------------------------

  const properties = z
    .record(z.string(), z.unknown())
    .optional()
    .describe(
      'Property values in the Notion API’s format, e.g. {"Due":{"date":{"start":"2026-12-15"}},"Status":{"status":{"name":"Doing"}}}',
    );
  const markdown = z.string().max(100_000);

  /** The title property's name, for a page or a database row. */
  async function titleProperty(kind: 'page' | 'database', parentId: string) {
    if (kind === 'page') return 'title';
    const database = await call<Json>('GET', `/databases/${encodeURIComponent(parentId)}`);
    return titlePropertyOf(database) ?? 'Name';
  }

  const titleValue = (title: string) => ({ title: [{ text: { content: title } }] });

  server.registerTool(
    'create_page',
    {
      title: 'Create a page or row',
      description:
        'Create a page under a page, or a row in a database (parent_type "database"), with an optional title, properties and Markdown content. Returns the new page.',
      inputSchema: {
        parent_id: id.describe('The parent page’s or database’s id'),
        parent_type: z.enum(['page', 'database']),
        title: z.string().max(2000).optional(),
        properties,
        content: markdown.optional().describe('The page’s content, in Markdown'),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    },
    run(
      async (args: {
        parent_id: string;
        parent_type: 'page' | 'database';
        title?: string;
        properties?: Json;
        content?: string;
      }) => {
        const props: Json = { ...(args.properties ?? {}) };
        if (args.title !== undefined) {
          props[await titleProperty(args.parent_type, args.parent_id)] = titleValue(args.title);
        }
        const parent =
          args.parent_type === 'page'
            ? { page_id: args.parent_id }
            : { database_id: args.parent_id };
        const made = await call<Json>('POST', '/pages', { parent, properties: props });
        if (args.content) {
          await call('PATCH', `/pages/${made.id as string}/markdown`, {
            markdown: args.content,
            mode: 'append',
          });
        }
        return { id: made.id, title: titleOf(made), url: made.url, page: made };
      },
    ),
  );

  server.registerTool(
    'update_page',
    {
      title: 'Change a page or row',
      description:
        'Change a page’s or row’s title and properties, or move it to the trash (in_trash true) or back. Content is changed with append_content or replace_content.',
      inputSchema: {
        id,
        title: z.string().max(2000).optional(),
        properties,
        in_trash: z.boolean().optional(),
      },
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
    },
    run(async (args: { id: string; title?: string; properties?: Json; in_trash?: boolean }) => {
      const props: Json = { ...(args.properties ?? {}) };
      if (args.title !== undefined) {
        const page = await call<Json>('GET', `/pages/${encodeURIComponent(args.id)}`);
        props[titlePropertyOf(page) ?? 'title'] = titleValue(args.title);
      }
      const body: Json = {};
      if (Object.keys(props).length > 0) body.properties = props;
      if (args.in_trash !== undefined) body.in_trash = args.in_trash;
      return call('PATCH', `/pages/${encodeURIComponent(args.id)}`, body);
    }),
  );

  server.registerTool(
    'append_content',
    {
      title: 'Add to a page',
      description: 'Add Markdown content at the end of a page or row.',
      inputSchema: { id, markdown },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    },
    run(({ id, markdown }: { id: string; markdown: string }) =>
      call('PATCH', `/pages/${encodeURIComponent(id)}/markdown`, { markdown, mode: 'append' }),
    ),
  );

  server.registerTool(
    'replace_content',
    {
      title: 'Rewrite a page',
      description:
        'Replace all of a page’s or row’s content with this Markdown (the old content stays in its history).',
      inputSchema: { id, markdown },
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
    },
    run(({ id, markdown }: { id: string; markdown: string }) =>
      call('PATCH', `/pages/${encodeURIComponent(id)}/markdown`, { markdown, mode: 'replace' }),
    ),
  );

  server.registerTool(
    'add_comment',
    {
      title: 'Comment on a page',
      description: 'Start a comment discussion on a page or row.',
      inputSchema: { page_id: id, text: z.string().min(1).max(2000) },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    },
    run(({ page_id, text }: { page_id: string; text: string }) =>
      call('POST', '/comments', {
        parent: { page_id },
        rich_text: [{ text: { content: text } }],
      }),
    ),
  );

  return server;
}

/**
 * Answer one MCP request (Streamable HTTP, stateless: a server per request, JSON replies).
 * The host has already checked who's asking (and the Origin).
 *
 * There is no stream of server messages, so a GET for one is refused with 405, as the spec
 * provides. (Answered with a stream that ended at once, the SDK's client opened it again every
 * second for as long as it stayed connected.)
 */
export async function handleMcpRequest(
  request: Request,
  ctx: McpContext,
  info: McpInfo,
  parsedBody?: unknown,
): Promise<Response> {
  if (request.method === 'GET') {
    return new Response(
      JSON.stringify({
        jsonrpc: '2.0',
        error: { code: -32000, message: 'Method not allowed: this server offers no SSE stream.' },
        id: null,
      }),
      { status: 405, headers: { allow: 'POST, DELETE', 'content-type': 'application/json' } },
    );
  }
  const server = createMcpServer(ctx, info);
  const transport = new WebStandardStreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true,
  });
  await server.connect(transport);
  try {
    return await transport.handleRequest(request, { parsedBody });
  } finally {
    void server.close();
  }
}
