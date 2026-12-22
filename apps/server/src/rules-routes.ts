/**
 * Row and field rules of a database (who sees which rows and properties): read and set by
 * those who may edit the database; anyone who may open it learns whether they're restricted.
 * The rules themselves are enforced everywhere else (see access/service.ts).
 */
import { parseRules } from '@workspace/database';
import type { FastifyInstance } from 'fastify';
import { atLeast } from './access/roles';
import { fail, requireUser } from './auth/context';
import type { ServerContext } from './context';

const uuid = { type: 'string', format: 'uuid' } as const;
const docId = { type: 'string', minLength: 1, maxLength: 128, pattern: '^[\\w-]+$' } as const;
const params = { type: 'object', properties: { id: uuid, databaseId: docId } } as const;

export function rulesRoutes(app: FastifyInstance, ctx: ServerContext) {
  const signedIn = requireUser(ctx);

  /** The database's scope and the person's role there; null when they may not open it. */
  async function where(workspaceId: string, databaseId: string, userId: string) {
    const access = await ctx.access.workspace(workspaceId);
    if (!access.isMember(userId)) return null;
    const roles = access.roles(userId);
    const scope = access.placementOf(databaseId);
    const role = scope ? roles.get(scope) : undefined;
    if (!atLeast(role, 'view')) return null;
    return { access, roles, manage: atLeast(role, 'edit') };
  }

  app.get<{ Params: { id: string; databaseId: string } }>(
    '/api/workspaces/:id/databases/:databaseId/rules',
    { preHandler: signedIn, schema: { params } },
    async (request, reply) => {
      const { id, databaseId } = request.params;
      const found = await where(id, databaseId, request.auth!.user.id);
      if (!found) return fail(reply, 404, 'not_found', 'No such database.');
      const { access, roles, manage } = found;
      return {
        // The rules only to those who set them.
        rules: manage ? (access.restrictions.rulesOf(databaseId) ?? null) : null,
        restricted: access.restrictedIn(roles, databaseId),
        canManage: manage,
      };
    },
  );

  app.put<{ Params: { id: string; databaseId: string }; Body: unknown }>(
    '/api/workspaces/:id/databases/:databaseId/rules',
    { preHandler: signedIn, schema: { params } },
    async (request, reply) => {
      const { id, databaseId } = request.params;
      const userId = request.auth!.user.id;
      const found = await where(id, databaseId, userId);
      if (!found) return fail(reply, 404, 'not_found', 'No such database.');
      if (found.access.isSealed(databaseId)) {
        return fail(
          reply,
          400,
          'encrypted',
          'An encrypted teamspace’s databases have no row rules.',
        );
      }
      if (!found.manage) {
        return fail(
          reply,
          403,
          'forbidden',
          'Only people who can edit the database set its rules.',
        );
      }
      if (!(await found.access.isDatabaseDoc(databaseId))) {
        return fail(reply, 404, 'not_found', 'No such database.');
      }
      const rules = parseRules(request.body);
      if (typeof rules === 'string') return fail(reply, 400, 'invalid_request', rules);
      const saved = await ctx.access.setRules(id, databaseId, rules, userId);
      // What's hidden from anyone isn't searchable (see the indexer).
      await ctx.indexer.reindex(id, databaseId);
      return { rules: saved, restricted: false, canManage: true };
    },
  );
}
