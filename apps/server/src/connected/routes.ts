/**
 * Connected apps, one way for every app (`connected/search.ts` holds the adapters):
 *
 * - `GET /api/workspaces/:id/connected/search?q=&app=&plugin=`: the person's connected apps
 *   searched at once, grouped by app: each thing's title, what it is, one line and its link.
 * - `GET /api/workspaces/:id/connected/browse?parent=&app=&plugin=&q=`: drill-down, one level
 *   at a time: each app's first level (no `parent`), or what is under a thing (its id).
 * - `POST /api/workspaces/:id/connected/preview`: a found thing (`id`) or a pasted link an app
 *   owns (`url`) as a hover card.
 * - `POST /api/workspaces/:id/connected/context`: found things' contents as text for an AI
 *   app (Connect AI's `get_ai_context`), each capped.
 * - `GET /api/workspaces/:id/connected/activity`: the activity log; members see their own,
 *   owners and admins everyone's.
 *
 * Every read is the person's own (their own connection to each app) and is logged.
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { fail, requireUser } from '../auth/context';
import type { ServerContext } from '../context';
import { RateLimiter } from '../api/plugin';
import { audit } from './audit';
import { browseConnected } from './browse';
import { contextForAi, previewItem, resolveLink, searchConnected } from './search';

const uuid = { type: 'string', format: 'uuid' } as const;
const itemId = { type: 'string', minLength: 1, maxLength: 4096 } as const;

type Params = { id: string };

export function connectedRoutes(app: FastifyInstance, ctx: ServerContext) {
  const { store, config } = ctx;
  const signedIn = requireUser(ctx);
  const ownOrigin = (() => {
    try {
      return new URL(config.publicUrl).origin;
    } catch {
      return null;
    }
  })();

  /** Only this server's own pages (or the apps, which send no Origin) may call these. */
  const sameOrigin = async (request: FastifyRequest, reply: FastifyReply) => {
    const origin = request.headers.origin;
    if (origin && origin !== ownOrigin) {
      return fail(reply, 403, 'forbidden_origin', 'Not from this Workspace.');
    }
  };
  const preHandler = [sameOrigin, signedIn];

  async function member(workspaceId: string, userId: string, reply: FastifyReply) {
    const role = await store.roleOf(workspaceId, userId);
    if (!role || role === 'bot' || role === 'guest') {
      void fail(reply, 404, 'not_found', 'No such workspace.');
      return null;
    }
    return role;
  }

  const limiter = new RateLimiter(2, 10);
  // Drilling down is many small steps (one per level), so it has its own, roomier bucket.
  const browseLimiter = new RateLimiter(3, 20);
  const limited = (reply: FastifyReply, userId: string, bucket = limiter) => {
    const wait = bucket.take(userId);
    if (!wait) return false;
    void reply
      .code(429)
      .header('retry-after', String(wait))
      .send({ error: 'rate_limited', message: 'Too many calls to other apps; wait a moment.' });
    return true;
  };

  app.get<{ Params: Params; Querystring: { q: string; app?: string; plugin?: string } }>(
    '/api/workspaces/:id/connected/search',
    {
      preHandler,
      schema: {
        params: { type: 'object', properties: { id: uuid } },
        querystring: {
          type: 'object',
          required: ['q'],
          properties: {
            q: { type: 'string', minLength: 1, maxLength: 200 },
            // A kind of app: a directory key (`github`, `notion`), or `mail` for every mail app.
            app: { type: 'string', pattern: '^[a-z0-9-]{1,64}$' },
            plugin: uuid,
          },
        },
      },
    },
    async (request, reply) => {
      const workspaceId = request.params.id;
      const userId = request.auth!.user.id;
      if (!(await member(workspaceId, userId, reply))) return reply;
      const q = request.query.q.trim();
      if (!q) return { groups: [], failed: [] };
      if (limited(reply, userId)) return reply;
      const { groups, failed, searched } = await searchConnected(ctx, workspaceId, userId, q, {
        app: request.query.app,
        plugin: request.query.plugin,
      });
      for (const p of searched) await audit(ctx, { plugin: p, userId, action: 'search' });
      return { groups, failed };
    },
  );

  app.get<{
    Params: Params;
    Querystring: { parent?: string; q?: string; app?: string; plugin?: string };
  }>(
    '/api/workspaces/:id/connected/browse',
    {
      preHandler,
      schema: {
        params: { type: 'object', properties: { id: uuid } },
        querystring: {
          type: 'object',
          properties: {
            parent: itemId,
            q: { type: 'string', maxLength: 200 },
            app: { type: 'string', pattern: '^[a-z0-9-]{1,64}$' },
            plugin: uuid,
          },
        },
      },
    },
    async (request, reply) => {
      const workspaceId = request.params.id;
      const userId = request.auth!.user.id;
      if (!(await member(workspaceId, userId, reply))) return reply;
      if (limited(reply, userId, browseLimiter)) return reply;
      const { groups, failed, browsed } = await browseConnected(ctx, workspaceId, userId, {
        parent: request.query.parent,
        q: request.query.q,
        app: request.query.app,
        plugin: request.query.plugin,
      });
      for (const p of browsed) await audit(ctx, { plugin: p, userId, action: 'browse' });
      return { groups, failed };
    },
  );

  app.post<{ Params: Params; Body: { id?: string; url?: string } }>(
    '/api/workspaces/:id/connected/preview',
    {
      preHandler,
      schema: {
        params: { type: 'object', properties: { id: uuid } },
        body: {
          type: 'object',
          additionalProperties: false,
          properties: { id: itemId, url: { type: 'string', minLength: 1, maxLength: 2048 } },
        },
      },
    },
    async (request, reply) => {
      const workspaceId = request.params.id;
      const userId = request.auth!.user.id;
      if (!(await member(workspaceId, userId, reply))) return reply;
      const { id, url } = request.body;
      if (!id && !url) return fail(reply, 400, 'invalid', 'Give a found thing or a link.');
      if (limited(reply, userId)) return reply;
      const preview = id
        ? await previewItem(ctx, workspaceId, userId, id)
        : await resolveLink(ctx, workspaceId, userId, url!);
      if (preview) {
        const plugin = await store.plugins.get(workspaceId, preview.pluginId);
        if (plugin) await audit(ctx, { plugin, userId, action: 'preview' });
      }
      return { preview };
    },
  );

  app.post<{ Params: Params; Body: { items: string[] } }>(
    '/api/workspaces/:id/connected/context',
    {
      preHandler,
      schema: {
        params: { type: 'object', properties: { id: uuid } },
        body: {
          type: 'object',
          required: ['items'],
          additionalProperties: false,
          properties: { items: { type: 'array', minItems: 1, maxItems: 20, items: itemId } },
        },
      },
    },
    async (request, reply) => {
      const workspaceId = request.params.id;
      const userId = request.auth!.user.id;
      if (!(await member(workspaceId, userId, reply))) return reply;
      if (limited(reply, userId)) return reply;
      const entries = await contextForAi(ctx, workspaceId, userId, request.body.items);
      return { entries };
    },
  );

  app.get<{ Params: Params; Querystring: { before?: number; limit?: number; everyone?: boolean } }>(
    '/api/workspaces/:id/connected/activity',
    {
      preHandler,
      schema: {
        params: { type: 'object', properties: { id: uuid } },
        querystring: {
          type: 'object',
          properties: {
            before: { type: 'integer', minimum: 0 },
            limit: { type: 'integer', minimum: 1, maximum: 200 },
            // Owners and admins: everyone's (else their own, like everyone else).
            everyone: { type: 'boolean' },
          },
        },
      },
    },
    async (request, reply) => {
      const workspaceId = request.params.id;
      const userId = request.auth!.user.id;
      const role = await member(workspaceId, userId, reply);
      if (!role) return reply;
      const manager = role === 'owner' || role === 'admin';
      const everyone = manager && request.query.everyone === true;
      const events = await store.connectedEvents.list(workspaceId, {
        userId: everyone ? null : userId,
        before: request.query.before ?? null,
        limit: request.query.limit ?? 100,
      });
      // Names for the people in it (owners and admins see everyone's).
      const names = new Map<string, string>();
      if (everyone) {
        for (const m of await store.teams.members(workspaceId)) names.set(m.userId, m.name);
      }
      return {
        canSeeEveryone: manager,
        events: events.map((e) => ({
          id: e.id,
          pluginId: e.pluginId,
          app: e.app,
          account: e.account,
          action: e.action,
          detail: e.detail,
          count: e.count,
          at: e.at,
          ...(everyone && {
            user: e.userId ? (names.get(e.userId) ?? 'Former member') : null,
          }),
        })),
      };
    },
  );
}
