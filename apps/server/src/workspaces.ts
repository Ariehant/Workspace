import type { FastifyInstance, FastifyReply } from 'fastify';
import { cleanSearchOptions, searchOptionsFromQuery, type SearchOptions } from '@workspace/core';
import { fail, requireUser } from './auth/context';
import type { ServerContext } from './context';

const name = { type: 'string', minLength: 1, maxLength: 100 } as const;
const idParams = {
  type: 'object',
  properties: { id: { type: 'string', format: 'uuid' } },
} as const;

/** The workspaces a signed-in user belongs to. */
export function workspaceRoutes(app: FastifyInstance, ctx: ServerContext) {
  const signedIn = requireUser(ctx);
  const { store } = ctx;

  app.get('/api/workspaces', { preHandler: signedIn }, async (request) => ({
    workspaces: (await store.workspacesOf(request.auth!.user.id)).map((w) => ({
      id: w.id,
      name: w.name,
      role: w.role,
      // Whose workspace it is: shown to teammates (Settings → Sync lists it by name and owner).
      owner: w.owner,
      createdAt: w.createdAt,
    })),
  }));

  // `private`: the pages start as the creator's own (a workspace uploaded from a
  // desktop); otherwise in a teamspace everyone in the workspace can edit.
  app.post<{ Body: { name: string; private?: boolean } }>(
    '/api/workspaces',
    {
      preHandler: signedIn,
      schema: {
        body: {
          type: 'object',
          required: ['name'],
          properties: { name, private: { type: 'boolean' } },
        },
      },
    },
    async (request, reply) => {
      const title = request.body.name.trim();
      if (!title) return fail(reply, 400, 'invalid', 'Name the workspace.');
      const workspace = await store.createWorkspace(title, request.auth!.user.id, {
        firstScope: request.body.private ? 'private' : 'teamspace',
      });
      await ctx.members.refresh(workspace.id);
      return reply.code(201).send({ workspace: { ...workspace, role: 'owner' } });
    },
  );

  app.patch<{ Params: { id: string }; Body: { name: string } }>(
    '/api/workspaces/:id',
    {
      preHandler: signedIn,
      schema: {
        params: idParams,
        body: { type: 'object', required: ['name'], properties: { name } },
      },
    },
    async (request, reply) => {
      const role = await store.roleOf(request.params.id, request.auth!.user.id);
      // Not a member: as far as they can tell, it doesn't exist.
      if (!role) return fail(reply, 404, 'not_found', 'No such workspace.');
      if (role !== 'owner' && role !== 'admin') {
        return fail(reply, 403, 'forbidden', 'Only owners and admins can rename a workspace.');
      }
      const title = request.body.name.trim();
      if (!title) return fail(reply, 400, 'invalid', 'Name the workspace.');
      await store.renameWorkspace(request.params.id, title);
      return { workspace: { ...(await store.getWorkspace(request.params.id))!, role } };
    },
  );

  // Quick find for the web app: titles, row properties and content, like the desktop's.
  // Quick find's filters (Phase 8 N4): titles only, page trees, edited since, created by, sort.
  app.get<{
    Params: { id: string };
    Querystring: {
      q: string;
      limit?: number;
      titles?: string;
      tree?: string[];
      editedAfter?: number;
      createdBy?: string;
      sort?: string;
    };
  }>(
    '/api/workspaces/:id/search',
    {
      preHandler: signedIn,
      schema: {
        params: idParams,
        querystring: {
          type: 'object',
          required: ['q'],
          properties: {
            q: { type: 'string', maxLength: 200 },
            limit: { type: 'integer', minimum: 1, maximum: 50 },
            titles: { type: 'string', enum: ['1', 'true'] },
            tree: {
              type: 'array',
              maxItems: 50,
              items: { type: 'string', pattern: '^[A-Za-z0-9_:-]{1,128}$' },
            },
            editedAfter: { type: 'integer', minimum: 0 },
            createdBy: { type: 'string', pattern: '^[A-Za-z0-9_:-]{1,128}$' },
            sort: { type: 'string', enum: ['relevance', 'edited', 'created'] },
          },
        },
      },
    },
    async (request, reply) =>
      quickFind(
        request.params.id,
        request.auth!.user.id,
        request.query.q,
        searchOptionsFromQuery(request.query),
        reply,
      ),
  );

  // The same, with the filters in the body: "Search in this page" sends the ids of the page
  // and everything inside it (the server doesn't keep the tree's shape), too many for a URL.
  app.post<{ Params: { id: string }; Body: { q: string; options?: unknown } }>(
    '/api/workspaces/:id/search',
    {
      preHandler: signedIn,
      bodyLimit: 512 * 1024,
      schema: {
        params: idParams,
        body: {
          type: 'object',
          required: ['q'],
          properties: { q: { type: 'string', maxLength: 200 }, options: { type: 'object' } },
        },
      },
    },
    async (request, reply) =>
      quickFind(
        request.params.id,
        request.auth!.user.id,
        request.body.q,
        cleanSearchOptions(request.body.options),
        reply,
      ),
  );

  async function quickFind(
    workspaceId: string,
    userId: string,
    q: string,
    options: SearchOptions,
    reply: FastifyReply,
  ) {
    if (!(await store.roleOf(workspaceId, userId))) {
      return fail(reply, 404, 'not_found', 'No such workspace.');
    }
    const limit = options.limit ?? 20;
    const access = await ctx.access.workspace(workspaceId);
    const roles = access.roles(userId);
    const found = await store.search.search(
      workspaceId,
      q,
      // Rows hidden from them by row rules are left out below: room for others.
      access.restrictions.ruled().length > 0 ? Math.min(limit * 2, 100) : limit,
      await ctx.access.readableScopes(workspaceId, userId),
      options,
    );
    const results = found.filter((r) => access.canRead(roles, r.id)).slice(0, limit);
    return { results };
  }

  // My tasks: rows from every database where a Person property includes them, from the
  // index (no database is loaded). Rows and properties row rules hide from them are left out.
  app.get<{ Params: { id: string }; Querystring: { done?: string } }>(
    '/api/workspaces/:id/my-tasks',
    {
      preHandler: signedIn,
      schema: {
        params: { type: 'object', properties: { id: { type: 'string', format: 'uuid' } } },
        querystring: {
          type: 'object',
          properties: { done: { type: 'string', enum: ['0', '1', 'true', 'false'] } },
        },
      },
    },
    async (request, reply) => {
      const userId = request.auth!.user.id;
      if (!(await store.roleOf(request.params.id, userId))) {
        return fail(reply, 404, 'not_found', 'No such workspace.');
      }
      const access = await ctx.access.workspace(request.params.id);
      const roles = access.roles(userId);
      const includeDone = request.query.done === '1' || request.query.done === 'true';
      // Done ones are fetched too when a rule might hide what says "done" (then they show).
      const ruled = access.restrictions.ruled().length > 0;
      const found = await store.search.myTasks(request.params.id, userId, {
        includeDone: includeDone || ruled,
        scopes: await ctx.access.readableScopes(request.params.id, userId),
        limit: 500,
      });
      const tasks = [];
      for (const task of found) {
        if (!access.canReadDatabase(roles, task.databaseId)) continue;
        if (!access.canRead(roles, task.rowId)) continue;
        const hidden = access.databaseRules(userId, task.databaseId)
          ? access.hiddenFields(task.databaseId)
          : null;
        // Assigned through a property hidden from them: not theirs to know about.
        if (hidden?.has(task.personProperty)) continue;
        const dueHidden = task.dueProperty !== null && hidden?.has(task.dueProperty) === true;
        const statusHidden =
          task.statusProperty !== null && hidden?.has(task.statusProperty) === true;
        const doneHidden = task.doneProperty !== null && hidden?.has(task.doneProperty) === true;
        const done = doneHidden ? false : task.done;
        if (done && !includeDone) continue;
        tasks.push({
          rowId: task.rowId,
          title: task.title,
          icon: task.icon,
          databaseId: task.databaseId,
          databaseTitle: task.databaseTitle,
          due: dueHidden ? null : task.due,
          done,
          status: statusHidden ? null : task.status,
        });
      }
      return { tasks };
    },
  );

  // Where a page lives (a workspace page, or a row of which database), from the index.
  app.get<{ Params: { id: string; pageId: string } }>(
    '/api/workspaces/:id/pages/:pageId/location',
    {
      preHandler: signedIn,
      schema: {
        params: {
          type: 'object',
          properties: {
            id: { type: 'string', format: 'uuid' },
            pageId: { type: 'string', minLength: 1, maxLength: 128 },
          },
        },
      },
    },
    async (request, reply) => {
      if (!(await store.roleOf(request.params.id, request.auth!.user.id))) {
        return fail(reply, 404, 'not_found', 'No such workspace.');
      }
      const location = await store.search.locate(
        request.params.id,
        request.params.pageId,
        await ctx.access.readableScopes(request.params.id, request.auth!.user.id),
      );
      if (!location) return fail(reply, 404, 'not_found', 'Not indexed (yet).');
      const access = await ctx.access.workspace(request.params.id);
      if (!access.canRead(access.roles(request.auth!.user.id), request.params.pageId)) {
        return fail(reply, 404, 'not_found', 'Not indexed (yet).');
      }
      return location;
    },
  );
}
