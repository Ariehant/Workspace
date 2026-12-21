/**
 * The `/v1` API (Notion's shape, as the Workspace server serves it) for the apps on this
 * computer, over the hub's log: `/w/<workspace>/v1/…`, with the hub's token. The calendar
 * reads and writes a workspace's databases through it without a server, and its changes
 * reach the desktop live (and the server on the next Sync now, like the desktop's own).
 *
 * The same routes as the server's (`@workspace/api-core`): people, pages, databases and
 * search. Blocks, comments, Markdown and file uploads stay on the server.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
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
  type ApiRole,
  type ApiScope,
} from '@workspace/api-core';
import { ApiError, parseVersion } from '@workspace/api-model';
import { MEMBERS_DOC_ID, WORKSPACE_DOC_ID, isTreeDocId, pageUrl, userNames } from '@workspace/core';
import type { AccessScope, SyncHub } from '@workspace/sync';
import * as Y from 'yjs';
import { callsWriteTool, handleMcpRequest } from '@workspace/mcp';
import { AGENT_HEADER, findAgentClient } from './agents';
import type { HubStore } from './store';

/** Who the local API acts as: the apps on this computer. */
export const LOCAL_CLIENT_ID = 'this-computer';
/** The device its changes are stored as (not the server's: they go up on Sync now). */
export const LOCAL_API_DEVICE = 'hub-api';
/** The API path: `/w/<workspace>/v1/<route>`. */
export const API_PATH = /^\/w\/([A-Za-z0-9_-]{1,128})\/v1(\/.*)$/;

const MAX_BODY = 500 * 1024;

const client = (workspaceId: string, canWrite = true): ApiClient => ({
  id: LOCAL_CLIENT_ID,
  workspaceId,
  name: 'This computer',
  icon: null,
  capabilities: {
    readContent: true,
    updateContent: canWrite,
    insertContent: canWrite,
    readComments: true,
    insertComments: canWrite,
    userInfo: 'noEmail',
  },
});

/** The hub setting: whether AI apps on this computer may connect (off until turned on). */
export const AGENTS_SETTING = 'agents.enabled';
/** The MCP path: `/w/<workspace>/mcp`. */
export const MCP_PATH = /^\/w\/([A-Za-z0-9_-]{1,128})\/mcp$/;

export interface LocalApi {
  handle(
    request: IncomingMessage,
    res: ServerResponse,
    workspaceId: string,
    path: string,
  ): Promise<void>;
  /** MCP for AI apps on this computer (through the stdio bridge). */
  mcp(request: IncomingMessage, res: ServerResponse, workspaceId: string): Promise<void>;
}

export function localApi(
  store: HubStore,
  sync: SyncHub,
  /** The hub's address, for links to attachments. */
  baseUrl: () => string,
  /** The hub's version (what MCP clients are told). */
  version = '0.0.0',
): LocalApi {
  const table = new RouteTable();
  userRoutes(table.router);
  pageRoutes(table.router);
  databaseRoutes(table.router);
  searchRoutes(table.router);

  /** Edits to one doc wait their turn (each reads what the one before stored). */
  const running = new Map<string, Promise<unknown>>();
  const serial = async <T>(key: string, run: () => Promise<T>): Promise<T> => {
    const next = (running.get(key) ?? Promise.resolve()).catch(() => {}).then(run);
    running.set(key, next);
    try {
      return await next;
    } finally {
      if (running.get(key) === next) running.delete(key);
    }
  };

  const docOf = async (workspaceId: string, docId: string) => {
    const state = await store.docState(workspaceId, docId);
    if (!state) return null;
    const doc = new Y.Doc();
    Y.applyUpdate(doc, state);
    return doc;
  };

  const people = async (workspaceId: string) => {
    const names = userNames(
      await docOf(workspaceId, WORKSPACE_DOC_ID),
      await docOf(workspaceId, MEMBERS_DOC_ID),
    );
    return [...names].map(([id, name]) => ({ id, name, avatar: null, email: null }));
  };

  const host: ApiHost = {
    docState: (workspaceId, docId) => store.docState(workspaceId, docId),

    edit: (workspaceId, docId, userId, change, scope) =>
      serial(`${workspaceId}/${docId}`, async () => {
        const state = await store.docState(workspaceId, docId);
        const doc = new Y.Doc();
        if (state) Y.applyUpdate(doc, state);
        const updates: Uint8Array[] = [];
        doc.on('update', (update: Uint8Array) => updates.push(update));
        try {
          const result = change(doc);
          if (updates.length > 0) {
            // A new doc: where it goes, for the server (as an app's push would say).
            if (!state && scope) store.setDocScope(workspaceId, docId, scope);
            await sync.appendAs(
              workspaceId,
              [{ docId, data: Y.mergeUpdates(updates) }],
              LOCAL_API_DEVICE,
              userId,
            );
          }
          return result;
        } finally {
          doc.destroy();
        }
      }),

    // No search index here: a row is found by looking through the databases.
    locateRow: async () => null,

    links: async (workspaceId) => ({
      fileUrl: (id) => ({
        url: `${baseUrl()}/api/workspaces/${workspaceId}/files/${encodeURIComponent(id)}`,
        expiry_time: new Date(Date.now() + 3600_000).toISOString(),
      }),
      pageUrl: (id) => pageUrl(id),
    }),

    workspaceName: async (workspaceId) =>
      store.workspaces().find((w) => w.id === workspaceId)?.name ?? '',

    people,
    bots: async (workspaceId) => [client(workspaceId)],
  };

  /**
   * What the apps here may see: a workspace synced with a server has the scopes the server
   * gave (the person's roles: the server checks them again on Sync now), and none before the
   * server has said (or when it gives none); one that has never synced with a server is all
   * theirs, in one tree.
   */
  async function accessOf(workspaceId: string): Promise<ApiAccess> {
    const upstream = store.upstream(workspaceId);
    const given = (upstream.scopes as AccessScope[] | null) ?? [];
    const scopes: { scope: ApiScope; role: ApiRole }[] = given.map((s) => ({
      scope: { id: s.id, treeDoc: s.treeDoc },
      role: s.role,
    }));
    if (upstream.server === null) {
      const trees = store.docIds(workspaceId).filter(isTreeDocId);
      if (!trees.includes(WORKSPACE_DOC_ID)) trees.unshift(WORKSPACE_DOC_ID);
      for (const tree of trees) scopes.push({ scope: { id: tree, treeDoc: tree }, role: 'full' });
    }
    const roles = new Map(scopes.map((s) => [s.scope.id, s.role]));
    const members = new Set((await people(workspaceId)).map((p) => p.id));
    return {
      roles: () => roles,
      scope: (id) => scopes.find((s) => s.scope.id === id)?.scope,
      placementOf: (docId) => store.docScope(workspaceId, docId) ?? undefined,
      databaseOfRow: () => undefined,
      isMember: (userId) => members.has(userId) || userId === LOCAL_CLIENT_ID,
    };
  }

  const send = (res: ServerResponse, status: number, body: unknown) => {
    const text = JSON.stringify(body);
    res.writeHead(status, {
      'content-type': 'application/json',
      'content-length': Buffer.byteLength(text),
    });
    res.end(text);
  };
  const fail = (res: ServerResponse, error: ApiError) => send(res, error.status, error.toJSON());

  async function readBody(request: IncomingMessage): Promise<unknown> {
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of request) {
      size += (chunk as Buffer).length;
      if (size > MAX_BODY) {
        throw new ApiError(
          'validation_error',
          `Request body too large (the limit is ${MAX_BODY / 1024} KB).`,
        );
      }
      chunks.push(chunk as Buffer);
    }
    const text = Buffer.concat(chunks).toString('utf8');
    if (!text) return undefined;
    try {
      return JSON.parse(text) as unknown;
    } catch {
      throw new ApiError('invalid_json', 'Error parsing JSON body.');
    }
  }

  /** The routes MCP tools call: the API's, and page content (loaded the first time). */
  let mcpRoutes: Promise<RouteTable> | null = null;
  const contentRoutes = () =>
    (mcpRoutes ??= import('@workspace/api-core/content').then(
      ({ markdownRoutes, commentRoutes, blockRoutes }) => {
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
        return routes;
      },
    ));

  const header = (request: IncomingMessage, name: string) => {
    const value = request.headers[name];
    return typeof value === 'string' ? value : undefined;
  };

  const mcpError = (res: ServerResponse, status: number, error: string, message: string) =>
    send(res, status, { error, error_description: message });

  return {
    async mcp(request, res, workspaceId) {
      // Only programs on this computer, never a web page (DNS rebinding, a page guessing ports).
      if (request.headers.origin) {
        return mcpError(res, 403, 'forbidden', 'Web pages can’t use this.');
      }
      if (!store.setting(AGENTS_SETTING, false)) {
        return mcpError(
          res,
          403,
          'agents_off',
          'AI apps on this computer are turned off. Turn them on in Workspace: Settings → Connect AI.',
        );
      }
      if (!store.hasWorkspace(workspaceId)) {
        return mcpError(res, 404, 'not_found', `No workspace ${workspaceId} on this computer.`);
      }
      let body: unknown;
      try {
        body = request.method === 'POST' ? await readBody(request) : undefined;
      } catch (error) {
        return mcpError(res, 400, 'invalid_request', (error as Error).message);
      }
      // Which app this is, as the person set it up here: that decides what it may do.
      const agent = findAgentClient(store, header(request, AGENT_HEADER));
      if (!agent || agent.workspaceId !== workspaceId) {
        return mcpError(
          res,
          403,
          'not_set_up',
          'This app isn’t set up in Workspace. Add it in Settings → Connect AI, and use the setup shown there.',
        );
      }
      const canWrite = agent.access === 'write';
      if (!canWrite && callsWriteTool(body)) {
        return mcpError(
          res,
          403,
          'insufficient_scope',
          'This connection may only read (it was set up as Read only).',
        );
      }
      try {
        const view = new ApiView(
          host,
          client(workspaceId, canWrite),
          '2022-06-28',
          await accessOf(workspaceId),
        );
        await view.prepare();
        const headers = new Headers();
        for (const [key, value] of Object.entries(request.headers)) {
          if (typeof value === 'string') headers.set(key, value);
        }
        const response = await handleMcpRequest(
          new Request(`http://hub${request.url ?? '/'}`, { method: request.method, headers }),
          { view, routes: await contentRoutes(), canWrite },
          { name: 'workspace', version: version },
          body,
        );
        const out = Buffer.from(await response.arrayBuffer());
        const head: Record<string, string> = {};
        response.headers.forEach((value, key) => {
          if (key !== 'content-length' && key !== 'transfer-encoding') head[key] = value;
        });
        res.writeHead(response.status, { ...head, 'content-length': out.length });
        res.end(out);
      } catch (error) {
        console.error('MCP request failed', error);
        mcpError(res, 500, 'internal', 'Unexpected error occurred.');
      }
    },

    async handle(request, res, workspaceId, path) {
      const url = new URL(path, 'http://hub');
      const method = request.method ?? 'GET';
      try {
        const found = table.match(method, url.pathname);
        if (!found) {
          throw new ApiError(
            'invalid_request_url',
            `Invalid request URL: ${method} ${url.pathname}`,
          );
        }
        const header = request.headers['notion-version'];
        if (header === undefined) {
          throw new ApiError(
            'missing_version',
            'Notion-Version header failed validation: it is missing.',
          );
        }
        const version = parseVersion(header);
        if (!version) {
          throw new ApiError(
            'invalid_request',
            `Notion-Version header failed validation: "${String(header)}" isn't a version.`,
          );
        }
        if (!store.hasWorkspace(workspaceId)) {
          throw new ApiError('object_not_found', `No workspace ${workspaceId} on this computer.`);
        }
        const body = await readBody(request);
        const api = new ApiView(host, client(workspaceId), version, await accessOf(workspaceId));
        await api.prepare();
        const query: Record<string, unknown> = Object.fromEntries(url.searchParams);
        send(res, 200, await found.handler({ api, params: found.params, query, body }));
      } catch (error) {
        if (error instanceof ApiError) return fail(res, error);
        console.error('API request failed', error);
        fail(res, new ApiError('internal_server_error', 'Unexpected error occurred.'));
      }
    },
  };
}
