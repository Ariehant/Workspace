/**
 * Plugins: other apps' MCP servers a workspace connects to, whose tools its buttons and
 * automations call (the other way round from `/mcp`, where AI apps connect to Workspace).
 *
 * - `GET /api/workspaces/:id/plugins`: members see the plugins and their tools (to pick in
 *   buttons and automations) and which they may use; owners and admins also see where they
 *   are, how they sign in, and what went wrong.
 * - `POST`, `PATCH /:pluginId`, `DELETE /:pluginId`: owners and admins add, change (name,
 *   who may use it, tools turned off, a new header value) and remove them.
 * - `POST /:pluginId/connect`: list its tools again; for OAuth, start signing in (an address
 *   to open). The sign-in comes back to `GET /api/plugins/oauth/callback`, in the browser
 *   that started it (a cookie says so, so a link sent to someone else can't connect their
 *   account to this workspace).
 */
import type { MemberRole, Plugin } from '@workspace/storage-remote';
import type { FastifyInstance, FastifyReply } from 'fastify';
import { createHash, timingSafeEqual } from 'node:crypto';
import { authenticate, fail, requireUser } from '../auth/context';
import type { ServerContext } from '../context';
import { CALLBACK_PATH, PluginError, headerNameProblem } from './client';
import { pluginUrlProblem } from './net';
import { mayUse } from './run';

const uuid = { type: 'string', format: 'uuid' } as const;
const name = { type: 'string', minLength: 1, maxLength: 100 } as const;
const usableBy = { type: 'string', enum: ['admins', 'members'] } as const;
const headerValue = { type: 'string', minLength: 1, maxLength: 4096 } as const;
const STATE_COOKIE = 'ws_plugin_signin';
const START_PATH = '/api/plugins/oauth/start';
const MAX_PLUGINS = 50;

type Params = { id: string };
type PluginParams = { id: string; pluginId: string };

const manages = (role: MemberRole | null) => role === 'owner' || role === 'admin';
const escapeHtml = (text: string) => text.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const digest = (s: string) => createHash('sha256').update(s).digest();

/** What someone sees of a plugin. */
function view(plugin: Plugin, manager: boolean, usable: boolean, publicUrl = '') {
  return {
    id: plugin.id,
    name: plugin.name,
    usableBy: plugin.usableBy,
    canUse: usable,
    status: plugin.status,
    tools: plugin.tools.filter((t) => manager || !plugin.disabledTools.includes(t.name)),
    disabledTools: plugin.disabledTools,
    lastUsedAt: plugin.lastUsedAt,
    ...(manager && {
      url: plugin.url,
      auth: plugin.auth,
      headerName: plugin.headerName,
      lastError: plugin.lastError,
      createdAt: plugin.createdAt,
      // Where to open the sign-in (in a browser signed in to Workspace).
      ...(plugin.auth === 'oauth' &&
        publicUrl && {
          signInUrl: `${publicUrl}${START_PATH}?workspace=${plugin.workspaceId}&plugin=${plugin.id}`,
        }),
    }),
  };
}

export function pluginRoutes(app: FastifyInstance, ctx: ServerContext) {
  const { store, config } = ctx;
  const signedIn = requireUser(ctx);

  /** The caller's role, or a 404 for non-members (and bots), or 403 if `manage` and not one. */
  async function roleIn(
    workspaceId: string,
    userId: string,
    reply: FastifyReply,
    manage: boolean,
  ): Promise<MemberRole | null> {
    const role = await store.roleOf(workspaceId, userId);
    if (!role || role === 'bot' || role === 'guest') {
      void fail(reply, 404, 'not_found', 'No such workspace.');
      return null;
    }
    if (manage && !manages(role)) {
      void fail(reply, 403, 'forbidden', 'Only owners and admins manage plugins.');
      return null;
    }
    return role;
  }

  const pluginError = (reply: FastifyReply, error: unknown) => {
    if (!(error instanceof PluginError)) throw error;
    const status = error.code === 'not_found' ? 404 : error.code === 'needs_auth' ? 409 : 502;
    return fail(reply, status, error.code, error.message);
  };

  app.get<{ Params: Params }>(
    '/api/workspaces/:id/plugins',
    { preHandler: signedIn, schema: { params: { type: 'object', properties: { id: uuid } } } },
    async (request, reply) => {
      const userId = request.auth!.user.id;
      const role = await roleIn(request.params.id, userId, reply, false);
      if (!role) return reply;
      const manager = manages(role);
      const plugins = await store.plugins.list(request.params.id);
      const shown = [];
      for (const p of plugins)
        shown.push(view(p, manager, await mayUse(ctx, p, userId), config.publicUrl));
      return { plugins: shown, canManage: manager, redirectUrl: ctx.plugins.redirectUrl };
    },
  );

  app.post<{
    Params: Params;
    Body: {
      name: string;
      url: string;
      auth: 'none' | 'header' | 'oauth';
      headerName?: string;
      headerValue?: string;
      usableBy?: 'admins' | 'members';
    };
  }>(
    '/api/workspaces/:id/plugins',
    {
      preHandler: signedIn,
      schema: {
        params: { type: 'object', properties: { id: uuid } },
        body: {
          type: 'object',
          required: ['name', 'url', 'auth'],
          additionalProperties: false,
          properties: {
            name,
            url: { type: 'string', maxLength: 2048 },
            auth: { type: 'string', enum: ['none', 'header', 'oauth'] },
            headerName: { type: 'string', maxLength: 64 },
            headerValue,
            usableBy,
          },
        },
      },
    },
    async (request, reply) => {
      const workspaceId = request.params.id;
      const userId = request.auth!.user.id;
      if (!(await roleIn(workspaceId, userId, reply, true))) return reply;
      const b = request.body;
      const problem = pluginUrlProblem(b.url, config.plugins);
      if (problem) return fail(reply, 400, 'invalid_url', problem);
      if (b.auth === 'header') {
        const headerProblem = headerNameProblem(b.headerName ?? '');
        if (headerProblem) return fail(reply, 400, 'invalid_header', headerProblem);
        if (!b.headerValue) return fail(reply, 400, 'invalid_header', 'Give the header’s value.');
      }
      if ((await store.plugins.list(workspaceId)).length >= MAX_PLUGINS) {
        return fail(reply, 400, 'too_many', `A workspace has at most ${MAX_PLUGINS} plugins.`);
      }
      const plugin = await store.plugins.create({
        workspaceId,
        name: b.name.trim(),
        url: b.url,
        auth: b.auth,
        headerName: b.auth === 'header' ? b.headerName! : null,
        usableBy: b.usableBy ?? 'admins',
        createdBy: userId,
      });
      if (b.auth === 'header') {
        await ctx.plugins.saveSecret(workspaceId, plugin.id, { header: b.headerValue! });
      }
      // Without a sign-in to do, see what it offers now (a failure is shown, not refused).
      if (b.auth !== 'oauth') {
        await ctx.plugins.refresh(workspaceId, plugin.id).catch(() => {});
      }
      const saved = (await store.plugins.get(workspaceId, plugin.id))!;
      return reply.code(201).send(view(saved, true, true, config.publicUrl));
    },
  );

  app.patch<{
    Params: PluginParams;
    Body: {
      name?: string;
      usableBy?: 'admins' | 'members';
      disabledTools?: string[];
      headerValue?: string;
    };
  }>(
    '/api/workspaces/:id/plugins/:pluginId',
    {
      preHandler: signedIn,
      schema: {
        params: { type: 'object', properties: { id: uuid, pluginId: uuid } },
        body: {
          type: 'object',
          additionalProperties: false,
          properties: {
            name,
            usableBy,
            disabledTools: {
              type: 'array',
              maxItems: 200,
              items: { type: 'string', maxLength: 200 },
            },
            headerValue,
          },
        },
      },
    },
    async (request, reply) => {
      const { id: workspaceId, pluginId } = request.params;
      if (!(await roleIn(workspaceId, request.auth!.user.id, reply, true))) return reply;
      const b = request.body;
      const plugin = await store.plugins.update(workspaceId, pluginId, {
        name: b.name?.trim(),
        usableBy: b.usableBy,
        disabledTools: b.disabledTools && [...new Set(b.disabledTools)],
      });
      if (!plugin) return fail(reply, 404, 'not_found', 'No such plugin.');
      if (b.headerValue !== undefined) {
        if (plugin.auth !== 'header') {
          return fail(reply, 400, 'invalid_header', 'This plugin doesn’t sign in with a header.');
        }
        await ctx.plugins.saveSecret(workspaceId, pluginId, { header: b.headerValue });
        await ctx.plugins.refresh(workspaceId, pluginId).catch(() => {});
      }
      return view((await store.plugins.get(workspaceId, pluginId))!, true, true);
    },
  );

  app.delete<{ Params: PluginParams }>(
    '/api/workspaces/:id/plugins/:pluginId',
    {
      preHandler: signedIn,
      schema: { params: { type: 'object', properties: { id: uuid, pluginId: uuid } } },
    },
    async (request, reply) => {
      const { id: workspaceId, pluginId } = request.params;
      if (!(await roleIn(workspaceId, request.auth!.user.id, reply, true))) return reply;
      if (!(await store.plugins.delete(workspaceId, pluginId))) {
        return fail(reply, 404, 'not_found', 'No such plugin.');
      }
      return { ok: true };
    },
  );

  /** The page the sign-in ends on (in the tab it opened). */
  const donePage = (reply: FastifyReply, status: number, title: string, text: string) =>
    reply
      .code(status)
      .type('text/html; charset=utf-8')
      .header(
        'content-security-policy',
        "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'",
      )
      .header('cache-control', 'no-store')
      .header('referrer-policy', 'no-referrer')
      .clearCookie(STATE_COOKIE, { path: CALLBACK_PATH })
      .send(
        `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width">` +
          `<title>${escapeHtml(title)}</title>` +
          `<body style="font:15px/1.5 system-ui,sans-serif;max-width:30rem;margin:10vh auto;padding:0 1rem;color:#1f2328">` +
          `<h1 style="font-size:1.3rem">${escapeHtml(title)}</h1><p>${escapeHtml(text)}</p>` +
          `<p><a href="${escapeHtml(config.publicUrl)}/">Back to Workspace</a></p>`,
      );

  /** The sign-in's state, in this browser only (sent back with the callback). */
  const bindState = (reply: FastifyReply, authorizationUrl: string) =>
    reply.setCookie(STATE_COOKIE, new URL(authorizationUrl).searchParams.get('state') ?? '', {
      path: CALLBACK_PATH,
      httpOnly: true,
      // Sent on the sign-in's way back (a top-level navigation from the other site).
      sameSite: 'lax',
      secure: config.publicUrl.startsWith('https:'),
      maxAge: 10 * 60,
    });

  app.post<{ Params: PluginParams }>(
    '/api/workspaces/:id/plugins/:pluginId/connect',
    {
      preHandler: signedIn,
      schema: { params: { type: 'object', properties: { id: uuid, pluginId: uuid } } },
    },
    async (request, reply) => {
      const { id: workspaceId, pluginId } = request.params;
      const userId = request.auth!.user.id;
      if (!(await roleIn(workspaceId, userId, reply, true))) return reply;
      try {
        const started = await ctx.plugins.startSignIn(workspaceId, pluginId, userId);
        if ('authorizationUrl' in started) {
          bindState(reply, started.authorizationUrl);
          return { authorizationUrl: started.authorizationUrl };
        }
        return view((await store.plugins.get(workspaceId, pluginId))!, true, true);
      } catch (error) {
        return pluginError(reply, error);
      }
    },
  );

  /**
   * Start an OAuth sign-in from a link opened in a browser (the apps open it there, the
   * desktop app in the default browser): signed in to Workspace in that browser, as an owner
   * or admin, it goes on to the other app's sign-in, and comes back to this browser.
   */
  app.get<{ Querystring: { workspace?: string; plugin?: string } }>(
    START_PATH,
    { config: { rateLimit: { max: 30, timeWindow: '1 minute' } } },
    async (request, reply) => {
      const { workspace, plugin } = request.query;
      const auth = await authenticate(ctx, request);
      if (!auth || auth.via !== 'cookie') {
        return donePage(
          reply,
          401,
          'Sign in to Workspace first',
          'Sign in to Workspace in this browser, then open the sign-in link again.',
        );
      }
      const ids = /^[0-9a-f-]{36}$/;
      const role =
        workspace && plugin && ids.test(workspace) && ids.test(plugin)
          ? await store.roleOf(workspace, auth.user.id)
          : null;
      if (!manages(role)) {
        return donePage(
          reply,
          403,
          'Sign-in not started',
          'Only the workspace’s owners and admins sign plugins in.',
        );
      }
      try {
        const started = await ctx.plugins.startSignIn(workspace!, plugin!, auth.user.id);
        if (!('authorizationUrl' in started)) {
          return donePage(
            reply,
            200,
            'Connected',
            'You can close this tab and go back to Workspace.',
          );
        }
        bindState(reply, started.authorizationUrl);
        return reply.redirect(started.authorizationUrl, 302);
      } catch (error) {
        if (!(error instanceof PluginError)) throw error;
        return donePage(reply, 400, 'Sign-in not started', error.message);
      }
    },
  );

  app.get<{ Querystring: { code?: string; state?: string; error?: string } }>(
    CALLBACK_PATH,
    { config: { rateLimit: { max: 30, timeWindow: '1 minute' } } },
    async (request, reply) => {
      const { code, state, error } = request.query;
      const cookie = request.cookies[STATE_COOKIE] ?? '';
      if (typeof state !== 'string' || !state || !timingSafeEqual(digest(state), digest(cookie))) {
        return donePage(
          reply,
          400,
          'Sign-in not finished',
          'This sign-in wasn’t started in this browser, or it expired. Start it again from Settings → Plugins.',
        );
      }
      if (error || typeof code !== 'string' || !code) {
        const pending = await store.plugins.finishSignIn(state);
        if (pending) {
          await store.plugins.setStatus(
            pending.plugin.workspaceId,
            pending.plugin.id,
            'needs_auth',
            `Sign-in refused: ${String(error ?? 'no code').slice(0, 200)}`,
          );
        }
        return donePage(reply, 400, 'Sign-in not finished', 'The app didn’t allow the sign-in.');
      }
      try {
        const plugin = await ctx.plugins.finishSignIn(state, code);
        return donePage(
          reply,
          200,
          `Connected ${plugin.name}`,
          'You can close this tab and go back to Workspace.',
        );
      } catch (e) {
        if (!(e instanceof PluginError)) throw e;
        return donePage(reply, 400, 'Sign-in not finished', e.message);
      }
    },
  );
}
