/**
 * Members, invites and groups of a workspace:
 *
 * - Everyone but guests can see the members (with emails) and groups.
 * - Owners and admins invite people, change roles, remove people and manage groups. A
 *   member is an Editor, Commenter or Viewer (`access`): the most they may do anywhere.
 *   Only owners can make someone an owner or change an owner; a workspace always keeps
 *   at least one owner.
 * - Anyone can leave.
 *
 * Every change refreshes the members doc, and a changed role or removal closes the
 * person's sockets so their access is checked again.
 */
import { encodeInviteCode, seatOf, type InviteCode, type WorkspaceRole } from '@workspace/core';
import type { MemberAccess, MemberRole, ScopeRole } from '@workspace/storage-remote';
import { normalizeEmail } from '@workspace/storage-remote';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { fail, requireUser } from '../auth/context';
import { randomToken } from '../auth/passwords';
import type { ServerContext } from '../context';

export const INVITE_TTL_MS = 7 * 24 * 3_600_000;
const MAX_INVITES_PER_REQUEST = 50;

const uuid = { type: 'string', format: 'uuid' } as const;
const groupName = { type: 'string', minLength: 1, maxLength: 100 } as const;
const role = { type: 'string', enum: ['owner', 'admin', 'member', 'guest'] } as const;
const inviteRole = { type: 'string', enum: ['admin', 'member', 'guest'] } as const;
const access = { type: 'string', enum: ['edit', 'comment', 'view'] } as const;
const email = { type: 'string', maxLength: 254, pattern: '^[^\\s@]+@[^\\s@]+$' } as const;
const params = (...extra: string[]) =>
  ({
    type: 'object',
    properties: Object.fromEntries(['id', ...extra].map((k) => [k, uuid])),
  }) as const;

const manages = (r: MemberRole) => r === 'owner' || r === 'admin';

export function memberRoutes(app: FastifyInstance, ctx: ServerContext) {
  const signedIn = requireUser(ctx);
  const { store } = ctx;
  const { teams } = store;

  /** The caller's role in the workspace, or a 404 if they aren't in it. */
  async function roleIn(
    request: FastifyRequest<{ Params: { id: string } }>,
    reply: FastifyReply,
  ): Promise<MemberRole | null> {
    const r = await store.roleOf(request.params.id, request.auth!.user.id);
    if (!r) {
      // As far as outsiders can tell, the workspace doesn't exist.
      void fail(reply, 404, 'not_found', 'No such workspace.');
      return null;
    }
    return r;
  }

  /** Owners and admins only; null (after replying) otherwise. */
  async function manager(
    request: FastifyRequest<{ Params: { id: string } }>,
    reply: FastifyReply,
  ): Promise<MemberRole | null> {
    const r = await roleIn(request, reply);
    if (!r) return null;
    if (!manages(r)) {
      void fail(reply, 403, 'forbidden', 'Only owners and admins can do that.');
      return null;
    }
    return r;
  }

  /** Not guests: they don't see who else is in the workspace (beyond names). */
  async function insider(
    request: FastifyRequest<{ Params: { id: string } }>,
    reply: FastifyReply,
  ): Promise<MemberRole | null> {
    const r = await roleIn(request, reply);
    if (!r) return null;
    if (r === 'guest') {
      void fail(reply, 403, 'forbidden', 'Guests can’t see the members list.');
      return null;
    }
    return r;
  }

  const changed = (workspaceId: string) => ctx.members.refresh(workspaceId);

  // --- Members ---------------------------------------------------------------------------

  app.get<{ Params: { id: string } }>(
    '/api/workspaces/:id/members',
    { preHandler: signedIn, schema: { params: params() } },
    async (request, reply) => {
      const me = await insider(request, reply);
      if (!me) return reply;
      const members = await teams.members(request.params.id);
      const self = members.find((m) => m.userId === request.auth!.user.id);
      return {
        role: me,
        access: self?.access ?? 'edit',
        members: members.map((m) => ({
          id: m.userId,
          name: m.name,
          email: m.email,
          avatar: m.avatar,
          role: m.role,
          access: m.access,
          joinedAt: m.joinedAt,
          disabled: m.disabled,
        })),
      };
    },
  );

  // A new role, and for a member their access (Editor, Commenter or Viewer; Editor if not given).
  app.patch<{
    Params: { id: string; userId: string };
    Body: { role: MemberRole; access?: MemberAccess };
  }>(
    '/api/workspaces/:id/members/:userId',
    {
      preHandler: signedIn,
      schema: {
        params: params('userId'),
        body: { type: 'object', required: ['role'], properties: { role, access } },
      },
    },
    async (request, reply) => {
      const me = await manager(request, reply);
      if (!me) return reply;
      const { id, userId } = request.params;
      const { role: next } = request.body;
      const nextAccess = next === 'member' ? (request.body.access ?? 'edit') : 'edit';
      const current = await store.membership(id, userId);
      if (!current) return fail(reply, 404, 'not_found', 'Not a member of this workspace.');
      if ((current.role === 'owner' || next === 'owner') && me !== 'owner') {
        return fail(reply, 403, 'forbidden', 'Only owners can change who is an owner.');
      }
      if (current.role === next && current.access === nextAccess) return { ok: true };
      if (!(await teams.setRole(id, userId, next, nextAccess))) {
        return fail(reply, 409, 'last_owner', 'A workspace needs at least one owner.');
      }
      request.log.info({ workspaceId: id, userId, role: next, access: nextAccess }, 'role changed');
      await changed(id);
      // Their open connections get the new access (no reconnect needed).
      await ctx.access.changed(id);
      return { ok: true };
    },
  );

  // Remove someone, or leave (your own id).
  app.delete<{ Params: { id: string; userId: string } }>(
    '/api/workspaces/:id/members/:userId',
    { preHandler: signedIn, schema: { params: params('userId') } },
    async (request, reply) => {
      const { id, userId } = request.params;
      const self = userId === request.auth!.user.id;
      const me = self ? await roleIn(request, reply) : await manager(request, reply);
      if (!me) return reply;
      const current = await store.roleOf(id, userId);
      if (!current) return fail(reply, 404, 'not_found', 'Not a member of this workspace.');
      if (!self && current === 'owner' && me !== 'owner') {
        return fail(reply, 403, 'forbidden', 'Only owners can remove an owner.');
      }
      if (!(await teams.removeMember(id, userId))) {
        return fail(
          reply,
          409,
          'last_owner',
          self
            ? 'You’re the only owner. Make someone else an owner first.'
            : 'A workspace needs at least one owner.',
        );
      }
      request.log.info({ workspaceId: id, userId, self }, 'member removed');
      await changed(id);
      await ctx.access.changed(id);
      ctx.realtime.disconnect(id, userId, true);
      // Their SSH connections too (they connect again if they're still in another workspace).
      ctx.ssh?.closeUser(userId);
      return { ok: true };
    },
  );

  // --- Invites ---------------------------------------------------------------------------

  /** Full access to a scope (a shared page), or null after replying. */
  async function sharer(
    request: FastifyRequest<{ Params: { id: string } }>,
    reply: FastifyReply,
    scopeId: string,
  ): Promise<MemberRole | null> {
    const r = await roleIn(request, reply);
    if (!r) return null;
    const access = await ctx.access.workspace(request.params.id);
    if (access.roles(request.auth!.user.id).get(scopeId) !== 'full') {
      void fail(reply, 403, 'forbidden', 'Only people with full access can invite to a page.');
      return null;
    }
    return r;
  }

  // Pending invites: all of them (owners and admins), or a page's (`scopeId`, its sharers).
  app.get<{ Params: { id: string }; Querystring: { scopeId?: string } }>(
    '/api/workspaces/:id/invites',
    {
      preHandler: signedIn,
      schema: { params: params(), querystring: { type: 'object', properties: { scopeId: uuid } } },
    },
    async (request, reply) => {
      const { scopeId } = request.query;
      if (scopeId) {
        if (!(await sharer(request, reply, scopeId))) return reply;
      } else if (!(await manager(request, reply))) return reply;
      const invites = await teams.pendingInvites(request.params.id);
      return {
        invites: invites
          .filter((i) => !scopeId || i.page?.scopeId === scopeId)
          .map((i) => ({
            id: i.id,
            email: i.email,
            role: i.role,
            access: i.access,
            invitedBy: i.invitedBy,
            createdAt: i.createdAt,
            expiresAt: i.expiresAt,
            page: i.page,
          })),
      };
    },
  );

  app.post<{
    Params: { id: string };
    Body: {
      emails: string[];
      role: Exclude<MemberRole, 'owner'>;
      /** For a member: Editor (default), Commenter or Viewer. */
      access?: MemberAccess;
      page?: { scopeId: string; role: ScopeRole };
    };
  }>(
    '/api/workspaces/:id/invites',
    {
      preHandler: signedIn,
      schema: {
        params: params(),
        body: {
          type: 'object',
          required: ['emails', 'role'],
          properties: {
            emails: {
              type: 'array',
              minItems: 1,
              maxItems: MAX_INVITES_PER_REQUEST,
              items: email,
            },
            role: inviteRole,
            access,
            page: {
              type: 'object',
              required: ['scopeId', 'role'],
              additionalProperties: false,
              properties: {
                scopeId: { type: 'string', format: 'uuid' },
                role: {
                  type: 'string',
                  enum: ['full', 'edit', 'content', 'create', 'comment', 'view'],
                },
              },
            },
          },
        },
      },
    },
    async (request, reply) => {
      const { id } = request.params;
      const { page } = request.body;
      if (page) {
        // From a page's Share dialog: anyone with full access to the page may invite guests
        // to it (owners and admins may invite as anything, as without a page).
        const r = await sharer(request, reply, page.scopeId);
        if (!r) return reply;
        if (!manages(r) && request.body.role !== 'guest') {
          return fail(reply, 403, 'forbidden', 'Only owners and admins can invite members.');
        }
      } else if (!(await manager(request, reply))) return reply;
      const workspace = (await store.getWorkspace(id))!;
      const owner = await store.workspaceOwner(id);
      const inviter = request.auth!.user;
      const members = new Map((await teams.members(id)).map((m) => [m.email, m]));
      const emails = [...new Set(request.body.emails.map(normalizeEmail))];
      const invites = [];
      const skipped = [];
      const added = [];
      for (const address of emails) {
        const member = members.get(address);
        if (member) {
          // Already in the workspace: a page's access is given at once (they're told).
          if (page && !member.disabled) {
            await ctx.sharing.grant(
              id,
              page.scopeId,
              `user:${member.userId}`,
              page.role,
              inviter.id,
            );
            added.push(address);
          } else {
            skipped.push(address);
          }
          continue;
        }
        const token = randomToken();
        const invite = await teams.createInvite({
          workspaceId: id,
          email: address,
          role: request.body.role,
          access: request.body.access,
          token,
          invitedBy: inviter.id,
          ttlMs: INVITE_TTL_MS,
          page: page ?? null,
        });
        const link = `${ctx.config.publicUrl}/invite/${token}`;
        let emailed = false;
        if (ctx.mailer) {
          try {
            await ctx.mailer.send({
              to: address,
              subject: page
                ? `${inviter.name} shared a page with you in ${workspace.name}`
                : `${inviter.name} invited you to ${workspace.name}`,
              text:
                (page
                  ? `${inviter.name} shared a page with you in the workspace “${workspace.name}”.\n\n`
                  : `${inviter.name} invited you to join the workspace “${workspace.name}”.\n\n`) +
                `Open this link to accept (it works once, for ${address}, ` +
                `for the next 7 days):\n\n${link}\n`,
            });
            emailed = true;
          } catch (error) {
            request.log.warn({ err: error }, 'invite email failed');
          }
        }
        invites.push({
          id: invite.id,
          email: invite.email,
          role: invite.role,
          access: invite.access,
          expiresAt: invite.expiresAt,
          // Only shown now: the server keeps just a hash of the token.
          link,
          // Teammates over SSH: the same invite as a code for the desktop app (with the
          // gateway's address and host key), when the gateway is on and has an address.
          code: inviteCode(ctx, {
            token,
            email: invite.email,
            workspace: workspace.name,
            owner,
            role: seatOf(invite.role as WorkspaceRole, invite.access),
          }),
          emailed,
        });
      }
      request.log.info({ workspaceId: id, count: invites.length }, 'invited');
      return reply.code(201).send({ invites, skipped, added });
    },
  );

  app.delete<{ Params: { id: string; inviteId: string } }>(
    '/api/workspaces/:id/invites/:inviteId',
    { preHandler: signedIn, schema: { params: params('inviteId') } },
    async (request, reply) => {
      // Owners and admins, or (an invite to a page) that page's sharers.
      const r = await roleIn(request, reply);
      if (!r) return reply;
      if (!manages(r)) {
        const invite = await teams.pendingInvite(request.params.id, request.params.inviteId);
        if (!invite?.page)
          return fail(reply, 403, 'forbidden', 'Only owners and admins can do that.');
        if (!(await sharer(request, reply, invite.page.scopeId))) return reply;
      }
      if (!(await teams.revokeInvite(request.params.id, request.params.inviteId))) {
        return fail(reply, 404, 'not_found', 'No such pending invite.');
      }
      return { ok: true };
    },
  );

  // --- Groups ----------------------------------------------------------------------------

  app.get<{ Params: { id: string } }>(
    '/api/workspaces/:id/groups',
    { preHandler: signedIn, schema: { params: params() } },
    async (request, reply) => {
      if (!(await insider(request, reply))) return reply;
      return { groups: await teams.groups(request.params.id) };
    },
  );

  app.post<{ Params: { id: string }; Body: { name: string } }>(
    '/api/workspaces/:id/groups',
    {
      preHandler: signedIn,
      schema: {
        params: params(),
        body: { type: 'object', required: ['name'], properties: { name: groupName } },
      },
    },
    async (request, reply) => {
      if (!(await manager(request, reply))) return reply;
      if (!request.body.name.trim()) return fail(reply, 400, 'invalid', 'Name the group.');
      const group = await teams.createGroup(request.params.id, request.body.name);
      if (!group) return fail(reply, 409, 'taken', 'There is already a group with this name.');
      return reply.code(201).send({ group });
    },
  );

  app.patch<{ Params: { id: string; groupId: string }; Body: { name: string } }>(
    '/api/workspaces/:id/groups/:groupId',
    {
      preHandler: signedIn,
      schema: {
        params: params('groupId'),
        body: { type: 'object', required: ['name'], properties: { name: groupName } },
      },
    },
    async (request, reply) => {
      if (!(await manager(request, reply))) return reply;
      if (!request.body.name.trim()) return fail(reply, 400, 'invalid', 'Name the group.');
      const result = await teams.renameGroup(
        request.params.id,
        request.params.groupId,
        request.body.name,
      );
      if (result === 'missing') return fail(reply, 404, 'not_found', 'No such group.');
      if (result === 'taken') {
        return fail(reply, 409, 'taken', 'There is already a group with this name.');
      }
      return { ok: true };
    },
  );

  app.delete<{ Params: { id: string; groupId: string } }>(
    '/api/workspaces/:id/groups/:groupId',
    { preHandler: signedIn, schema: { params: params('groupId') } },
    async (request, reply) => {
      if (!(await manager(request, reply))) return reply;
      if (!(await teams.deleteGroup(request.params.id, request.params.groupId))) {
        return fail(reply, 404, 'not_found', 'No such group.');
      }
      await ctx.access.changed(request.params.id);
      return { ok: true };
    },
  );

  app.put<{ Params: { id: string; groupId: string; userId: string } }>(
    '/api/workspaces/:id/groups/:groupId/members/:userId',
    { preHandler: signedIn, schema: { params: params('groupId', 'userId') } },
    async (request, reply) => {
      if (!(await manager(request, reply))) return reply;
      const { id, groupId, userId } = request.params;
      if (!(await teams.addToGroup(id, groupId, userId))) {
        return fail(reply, 404, 'not_found', 'No such group, or not a member of the workspace.');
      }
      await ctx.access.changed(id);
      return { ok: true };
    },
  );

  app.delete<{ Params: { id: string; groupId: string; userId: string } }>(
    '/api/workspaces/:id/groups/:groupId/members/:userId',
    { preHandler: signedIn, schema: { params: params('groupId', 'userId') } },
    async (request, reply) => {
      if (!(await manager(request, reply))) return reply;
      const { id, groupId, userId } = request.params;
      if (!(await teams.removeFromGroup(id, groupId, userId))) {
        return fail(reply, 404, 'not_found', 'Not in this group.');
      }
      await ctx.access.changed(id);
      return { ok: true };
    },
  );
}

/** Invite links: what one is for (no sign-in needed), and accepting it. */
export function inviteRoutes(app: FastifyInstance, ctx: ServerContext) {
  const signedIn = requireUser(ctx);
  const { teams } = ctx.store;
  const token = {
    type: 'object',
    properties: { token: { type: 'string', minLength: 1, maxLength: 200 } },
  } as const;
  const rateLimit = { max: 30, timeWindow: '1 minute' };

  app.get<{ Params: { token: string } }>(
    '/api/invites/:token',
    { config: { rateLimit }, schema: { params: token } },
    async (request, reply) => {
      const info = await teams.inviteInfo(request.params.token);
      if (!info) return fail(reply, 404, 'not_found', 'This invite link is not valid.');
      return {
        invite: {
          workspace: info.workspace.name,
          email: info.email,
          role: info.role,
          access: info.access,
          invitedBy: info.invitedByName,
          status: info.status,
        },
      };
    },
  );

  app.post<{ Params: { token: string } }>(
    '/api/invites/:token/accept',
    { preHandler: signedIn, config: { rateLimit }, schema: { params: token } },
    async (request, reply) => {
      const user = request.auth!.user;
      const result = await teams.acceptInvite(request.params.token, user);
      if (!result.ok) {
        switch (result.reason) {
          case 'not_found':
            return fail(reply, 404, 'not_found', 'This invite link is not valid.');
          case 'wrong_account': {
            const info = await teams.inviteInfo(request.params.token);
            return fail(
              reply,
              403,
              'wrong_account',
              `This invite is for ${info?.email ?? 'someone else'}, and you’re signed in as ${user.email}.`,
            );
          }
          case 'expired':
            return fail(reply, 410, 'expired', 'This invite has expired. Ask for a new one.');
          case 'revoked':
            return fail(reply, 410, 'revoked', 'This invite was withdrawn.');
          default:
            return fail(reply, 410, 'used', 'This invite has already been used.');
        }
      }
      await ctx.members.refresh(result.workspaceId);
      await ctx.access.changed(result.workspaceId);
      const workspace = (await ctx.store.getWorkspace(result.workspaceId))!;
      request.log.info({ workspaceId: workspace.id, userId: user.id }, 'invite accepted');
      return {
        workspace: {
          id: workspace.id,
          name: workspace.name,
          role: result.role,
          access: result.access,
        },
      };
    },
  );
}

/** Whether `invite` is a valid workspace invite for `address` (sign-up when invite-only). */
export async function workspaceInviteFor(
  ctx: ServerContext,
  invite: string,
  address: string,
): Promise<boolean> {
  const info = await ctx.store.teams.inviteInfo(invite);
  return info?.status === 'valid' && info.email === normalizeEmail(address);
}

/**
 * An invite as a code for the desktop app (teammates over SSH): the gateway's address and host
 * key, and the VPS relay with its join key when there is one; null without either way in.
 */
function inviteCode(
  ctx: ServerContext,
  invite: Pick<InviteCode, 'token' | 'email' | 'workspace' | 'owner' | 'role'>,
): string | null {
  const ssh = ctx.config.ssh;
  if (!ctx.ssh || !ssh || (!ssh.publicHost && !ssh.relay)) return null;
  return encodeInviteCode({
    ...invite,
    host: ssh.publicHost ?? '',
    port: ssh.publicHost ? ssh.publicPort : 0,
    fingerprint: ctx.ssh.fingerprint,
    ...(ssh.relay && {
      relay: {
        host: ssh.relay.host,
        port: ssh.relay.port,
        user: ssh.relay.user,
        fingerprint: ssh.relay.fingerprint,
        remotePort: ssh.relay.remotePort,
        key: ssh.relay.joinKey,
      },
    }),
  });
}
