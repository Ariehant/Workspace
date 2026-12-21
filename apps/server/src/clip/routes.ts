/**
 * The web clipper (`apps/clipper`): save an article or a selection from the browser straight
 * into a database, as a row with the page's content.
 *
 * - `GET /api/clip/databases`: the databases the person can add rows to (their role there
 *   is at least "can create pages"), names only: nothing else is read.
 * - `GET /api/clip/databases/:id`: one database's simple properties (select, status, tags,
 *   date, person, checkbox, text, number, URL) with their options, as the person sees them
 *   (row and field rules apply: hidden properties aren't there).
 * - `POST /api/clip` `{ databaseId, title, url?, html? | text?, values? }`: a new row, made as
 *   the person through the `/v1` API's own page route (so its checks and rules apply). The
 *   first URL property gets the page's address; the HTML becomes the row's content.
 *
 * Signed in with the server's OAuth (PKCE, dynamic registration) for `resource=<server>/api/clip`:
 * those tokens work here and nowhere else, and these routes take nothing else. Browsers may
 * call them only from extension pages (`chrome-extension://`, `moz-extension://`).
 */
import { ApiError, apiType } from '@workspace/api-model';
import { ApiView, RouteTable, atLeast, pageRoutes, type ApiClient } from '@workspace/api-core';
import { appendBlocks } from '@workspace/api-core/content';
import { WORKSPACE_DOC_ID, isInTrash, listPages, userNames, MEMBERS_DOC_ID } from '@workspace/core';
import { readDatabase, type Property } from '@workspace/database';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { RateLimiter } from '../api/plugin';
import { serverApiHost } from '../api/host';
import type { ServerContext } from '../context';

const API_VERSION = '2022-06-28';
/** The clipped HTML (the extension sends at most this much). */
const MAX_HTML = 500_000;
const MAX_TITLE = 2000;
/** Properties the popup can fill. */
const SIMPLE = new Set([
  'select',
  'status',
  'multiSelect',
  'date',
  'person',
  'checkbox',
  'text',
  'number',
  'url',
]);
const MAX_PEOPLE = 500;

const EXTENSION_ORIGIN = /^(chrome-extension|moz-extension):\/\/[a-z0-9-]{1,64}$/i;

type Json = Record<string, unknown>;

const pageRoute = (() => {
  const table = new RouteTable();
  pageRoutes(table.router);
  return table.match('POST', '/pages')!.handler;
})();

const escapeHtml = (text: string) => text.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

/** Plain text as paragraphs (a blank line between them), lines kept. */
const textHtml = (text: string) =>
  text
    .split(/\n{2,}/)
    .map((p) => p.trim())
    .filter(Boolean)
    .map((p) => `<p>${escapeHtml(p).replace(/\n/g, '<br>')}</p>`)
    .join('');

/** A value from the popup, in the `/v1` API's shape for the property. */
function apiValue(p: Property, value: unknown): Json {
  const type = apiType(p.type);
  const wrong = () =>
    new ApiError('validation_error', `values.${p.name} isn't a value for a ${type} property.`);
  const option = (v: unknown) => {
    if (typeof v !== 'string') throw wrong();
    const found = (p.config.options ?? []).find((o) => o.id === v || o.name === v);
    // Existing options only: adding one changes the database's structure.
    if (!found) throw new ApiError('validation_error', `values.${p.name}: no option “${v}”.`);
    return { id: found.id };
  };
  if (value === null || value === '') return { [type]: p.type === 'multiSelect' ? [] : null };
  switch (p.type) {
    case 'select':
    case 'status':
      return { [type]: option(value) };
    case 'multiSelect':
      if (!Array.isArray(value)) throw wrong();
      return { [type]: value.map(option) };
    case 'date':
      if (typeof value !== 'string') throw wrong();
      return { [type]: { start: value } };
    case 'person':
      if (!Array.isArray(value) || !value.every((v) => typeof v === 'string')) throw wrong();
      return { [type]: value.map((id) => ({ id })) };
    case 'checkbox':
      if (typeof value !== 'boolean') throw wrong();
      return { [type]: value };
    case 'number':
      if (typeof value !== 'number') throw wrong();
      return { [type]: value };
    case 'text':
      if (typeof value !== 'string') throw wrong();
      return { [type]: [{ type: 'text', text: { content: value.slice(0, 2000) } }] };
    case 'url':
      if (typeof value !== 'string') throw wrong();
      return { [type]: value };
    default:
      throw wrong();
  }
}

export function clipRoutes(app: FastifyInstance, ctx: ServerContext) {
  const { store, config } = ctx;
  const resource = `${config.publicUrl}/api/clip`;
  const host = serverApiHost(ctx);
  // Per connection: a burst of 20, then one request a second.
  const limiter = new RateLimiter(1, 20);

  const cors = (request: FastifyRequest, reply: FastifyReply) => {
    const origin = request.headers.origin;
    if (origin && EXTENSION_ORIGIN.test(origin)) {
      reply
        .header('access-control-allow-origin', origin)
        .header('access-control-allow-headers', 'authorization, content-type')
        .header('access-control-allow-methods', 'GET, POST, OPTIONS')
        .header('access-control-max-age', '600')
        .header('vary', 'origin');
    }
    return reply;
  };

  const fail = (reply: FastifyReply, status: number, error: string, message: string) =>
    reply.code(status).send({ error, message });

  /** The person the token acts for, as an API client that may add rows; null when refused. */
  async function caller(
    request: FastifyRequest,
    reply: FastifyReply,
  ): Promise<{ view: ApiView; userId: string } | null> {
    cors(request, reply);
    const origin = request.headers.origin;
    // Web pages must not drive it (only the extension, or no browser at all).
    if (origin && !EXTENSION_ORIGIN.test(origin)) {
      void fail(reply, 403, 'forbidden', 'Origin not allowed.');
      return null;
    }
    const bearer = /^Bearer\s+(\S+)$/i.exec(request.headers.authorization ?? '')?.[1];
    const connection = bearer ? await store.agents.byAccessToken(bearer) : null;
    if (!connection || connection.resource !== resource || connection.scope !== 'write') {
      void fail(reply, 401, 'unauthorized', 'Sign in to Workspace again.');
      return null;
    }
    const user = await store.accounts.userById(connection.userId);
    const access = await ctx.access.workspace(connection.workspaceId);
    if (!user || user.disabledAt || !access.isMember(connection.userId)) {
      await store.agents.revokeConnection(connection.id);
      void fail(reply, 401, 'unauthorized', 'This account can’t use that workspace now.');
      return null;
    }
    const wait = limiter.take(connection.id);
    if (wait > 0) {
      void reply.header('retry-after', String(wait));
      void fail(reply, 429, 'rate_limited', 'Too many clips; wait a moment.');
      return null;
    }
    const client: ApiClient = {
      id: connection.userId,
      workspaceId: connection.workspaceId,
      name: user.name,
      icon: null,
      capabilities: {
        readContent: true,
        updateContent: false,
        insertContent: true,
        readComments: false,
        insertComments: false,
        userInfo: 'noEmail',
      },
    };
    const view = new ApiView(host, client, API_VERSION, access);
    return { view, userId: connection.userId };
  }

  /** Run a handler, answering API errors as they are. */
  const handle =
    <R extends FastifyRequest>(run: (request: R, reply: FastifyReply) => Promise<unknown>) =>
    async (request: R, reply: FastifyReply) => {
      try {
        return await run(request, reply);
      } catch (error) {
        if (error instanceof ApiError) {
          return fail(reply, error.status, error.code, error.message);
        }
        throw error;
      }
    };

  for (const path of ['/api/clip', '/api/clip/databases', '/api/clip/databases/:id']) {
    app.options(path, async (request, reply) => cors(request, reply).code(204).send());
  }

  /** Databases the person may add rows to, in the scopes they can read. */
  async function addable(view: ApiView, userId: string) {
    const access = view.access;
    const roles = access.roles(userId);
    const found = new Map<string, { id: string; title: string; icon: string | null }>();
    for (const scope of view.readableScopes()) {
      const tree = await view.doc(scope.treeDoc);
      if (!tree) continue;
      for (const page of listPages(tree)) {
        if (page.kind !== 'database' || found.has(page.id) || isInTrash(tree, page.id)) continue;
        const role = roles.get(access.placementOf(page.id) ?? scope.id);
        if (!atLeast(role, 'create')) continue;
        found.set(page.id, { id: page.id, title: page.title || 'Untitled', icon: page.icon });
      }
    }
    return [...found.values()].sort((a, b) => a.title.localeCompare(b.title));
  }

  app.get(
    '/api/clip/databases',
    handle(async (request, reply) => {
      const who = await caller(request, reply);
      if (!who) return reply;
      const workspace = await store.getWorkspace(who.view.workspaceId);
      return {
        workspace: { id: who.view.workspaceId, name: workspace?.name ?? 'Workspace' },
        databases: await addable(who.view, who.userId),
      };
    }),
  );

  /** A database the person may add rows to; 404 otherwise. */
  async function target(view: ApiView, userId: string, id: string) {
    if (!(await addable(view, userId)).some((d) => d.id === id)) {
      throw new ApiError('object_not_found', 'No such database, or you can’t add to it.');
    }
    return view.database(id);
  }

  app.get<{ Params: { id: string } }>(
    '/api/clip/databases/:id',
    handle(async (request: FastifyRequest<{ Params: { id: string } }>, reply) => {
      const who = await caller(request, reply);
      if (!who) return reply;
      const database = await target(who.view, who.userId, request.params.id);
      const snapshot = readDatabase(database.db);
      const properties = snapshot.properties
        .filter((p) => SIMPLE.has(p.type))
        .map((p) => ({
          id: p.id,
          name: p.name,
          type: p.type,
          ...(p.config.options && {
            options: p.config.options.map((o) => ({ id: o.id, name: o.name, color: o.color })),
          }),
        }));
      let people: { id: string; name: string }[] = [];
      if (properties.some((p) => p.type === 'person')) {
        const names = userNames(
          await who.view.doc(WORKSPACE_DOC_ID),
          await who.view.doc(MEMBERS_DOC_ID),
        );
        people = [...names]
          .filter(([id]) => who.view.access.isMember(id))
          .map(([id, name]) => ({ id, name }))
          .slice(0, MAX_PEOPLE);
      }
      return {
        id: database.id,
        title: database.meta.title || 'Untitled',
        properties,
        people,
        me: who.userId,
      };
    }),
  );

  app.post<{ Body: Json | undefined }>(
    '/api/clip',
    { bodyLimit: 2 * MAX_HTML },
    handle(async (request: FastifyRequest<{ Body: Json | undefined }>, reply) => {
      const who = await caller(request, reply);
      if (!who) return reply;
      const body = request.body ?? {};
      const str = (key: string) => (typeof body[key] === 'string' ? (body[key] as string) : '');
      const invalid = (message: string) => new ApiError('validation_error', message);
      const databaseId = str('databaseId');
      if (!databaseId) throw invalid('databaseId should be a database’s id.');
      const url = str('url');
      if (url && !/^https?:\/\//i.test(url)) throw invalid('url should be an http(s) address.');
      const html = str('html');
      const text = str('text');
      if (html.length > MAX_HTML || text.length > MAX_HTML) {
        throw invalid(`The clip should be at most ${MAX_HTML / 1000} KB.`);
      }
      const values = body.values ?? {};
      if (typeof values !== 'object' || Array.isArray(values)) {
        throw invalid('values should be an object.');
      }
      const { view } = who;
      const database = await target(view, who.userId, databaseId);
      const properties = readDatabase(database.db).properties;
      const sent: Json = {};
      const titleProperty = properties.find((p) => p.type === 'title');
      const title = (str('title').trim() || url || 'Clipped page').slice(0, MAX_TITLE);
      if (titleProperty) sent[titleProperty.id] = { title: [{ text: { content: title } }] };
      for (const [key, value] of Object.entries(values as Json)) {
        const p = properties.find((x) => x.id === key);
        if (!p || !SIMPLE.has(p.type)) throw invalid(`values.${key} isn't a property you can set.`);
        sent[p.id] = apiValue(p, value);
      }
      const urlProperty = properties.find((p) => p.type === 'url' && !(p.id in sent));
      if (url && urlProperty) sent[urlProperty.id] = { url: url.slice(0, 2000) };

      await view.prepare();
      const made = (await pageRoute({
        api: view,
        params: {},
        query: {},
        body: { parent: { database_id: database.id }, properties: sent },
      })) as { id: string; url?: string };

      const content = html || (text ? textHtml(text) : '');
      if (content) {
        // Loaded when a clip has content (the HTML reader isn't needed otherwise).
        const { htmlBlocks } = await import('@workspace/importers/html');
        const blocks = htmlBlocks(`<body>${content}</body>`, {
          link: () => null,
          warn: () => {},
        });
        if (blocks.length) {
          const row = await view.locate(made.id);
          await appendBlocks(view, row, null, null, blocks as Parameters<typeof appendBlocks>[4]);
        }
      }
      request.log.info({ databaseId: database.id, rowId: made.id }, 'page clipped');
      return reply.code(201).send({
        id: made.id,
        databaseId: database.id,
        url: `${config.publicUrl}/w/${view.workspaceId}#page=${made.id}`,
      });
    }),
  );
}
