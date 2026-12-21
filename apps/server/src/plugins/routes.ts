/**
 * Integrations (plugins inside): other apps' MCP servers a workspace turns on, from the
 * directory (`INTEGRATION_CATALOG`) or by address, and each person's own connection to them
 * (the other way round from `/mcp`, where AI apps connect to Workspace).
 *
 * - `GET /api/workspaces/:id/plugins`: members see the integrations, their tools, which they
 *   may use and their own connection to each; owners and admins also see where they are and
 *   their OAuth client's ID.
 * - `POST`, `PATCH /:pluginId`, `DELETE /:pluginId`: owners and admins turn them on (a
 *   directory app, or an address and how it signs in), change them (name, address, who may
 *   use them, tools turned off, the OAuth client they registered) and remove them.
 * - `POST /:pluginId/connect`: connect one's own account: a token, or (OAuth) an address to
 *   sign in at; or list its tools again. The sign-in comes back to
 *   `GET /api/plugins/oauth/callback`, in the browser that started it (a cookie says so, so a
 *   link sent to someone else can't connect their account to this workspace).
 * - `DELETE /:pluginId/connection`: disconnect one's own account.
 * - `POST /:pluginId/run`: run a tool that only reads, as oneself (the `/` "From an
 *   integration" item): its answer, and as Markdown for the page.
 * - `GET /search?q=`: Quick find in one's connected apps that can search, at once (each
 *   given a few seconds).
 * - `POST /preview`: a link's preview (an issue, a page) read by the connected app it
 *   belongs to, with a tool that only reads; null when none of them can.
 */
import {
  answerMarkdown,
  catalogApp,
  previewCallFor,
  previewFrom,
  searchToolsFor,
  storedAuth,
  tokenHeaderValue,
} from '@workspace/core';
import type { MailAccount, MemberRole, Plugin, PluginConnection } from '@workspace/storage-remote';
import type { FastifyInstance, FastifyReply } from 'fastify';
import { createHash, timingSafeEqual } from 'node:crypto';
import { authenticate, fail, requireUser } from '../auth/context';
import type { ServerContext } from '../context';
import { CALLBACK_PATH, PluginError, headerNameProblem, type PluginOauthClient } from './client';
import { RateLimiter } from '../api/plugin';
import { pluginUrlProblem } from './net';
import { mayUse } from './run';
import { searchConnected } from '../connected/search';
import { MAIL_START_PATH, MailProblem, mailProvider } from '../mail/service';
import { builtinClient, loopbackRedirect, PROVIDER_NAMES } from '../connected/builtin';
import { audit, REVOKE_WORDS } from '../connected/audit';
import type { BuiltinProvider } from '@workspace/core';

const uuid = { type: 'string', format: 'uuid' } as const;
const name = { type: 'string', minLength: 1, maxLength: 100 } as const;
const usableBy = { type: 'string', enum: ['admins', 'members'] } as const;
const address = { type: 'string', maxLength: 2048 } as const;
const oauthClient = {
  type: ['object', 'null'],
  additionalProperties: false,
  required: ['clientId'],
  properties: {
    clientId: { type: 'string', minLength: 1, maxLength: 512 },
    clientSecret: { type: 'string', maxLength: 1024 },
  },
} as const;
const STATE_COOKIE = 'ws_plugin_signin';
/** How long a link preview waits for its app. */
const PREVIEW_TIMEOUT_MS = 5000;
const START_PATH = '/api/plugins/oauth/start';
const MAX_PLUGINS = 50;
/** The desktop app's one-off loopback listener (a port above the privileged ones). */
const desktopPort = { type: 'integer', minimum: 1024, maximum: 65535 } as const;
/** What a person sees of a tool by default: what it's for, never its arguments' schema. */
const toolView = (t: Plugin['tools'][number]) => ({
  name: t.name,
  title: t.title,
  description: t.description,
  readOnly: t.readOnly,
});
const MAIL_STATUS = {
  not_found: 404,
  forbidden: 403,
  needs_auth: 409,
  invalid: 400,
  failing: 502,
  needs_loopback: 409,
  refused: 403,
} as const;

type Params = { id: string };
type PluginParams = { id: string; pluginId: string };
type ClientBody = { clientId: string; clientSecret?: string } | null;

const manages = (role: MemberRole | null) => role === 'owner' || role === 'admin';
const escapeHtml = (text: string) => text.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const digest = (s: string) => createHash('sha256').update(s).digest();

const suppliedClient = (body: NonNullable<ClientBody>): PluginOauthClient => ({
  client: {
    client_id: body.clientId.trim(),
    ...(body.clientSecret && { client_secret: body.clientSecret }),
  },
  supplied: true,
});

/** What someone sees of an integration (with their own connection to it). */
function view(
  plugin: Plugin,
  opts: {
    manager: boolean;
    usable: boolean;
    connection: PluginConnection | null;
    client?: PluginOauthClient | null;
    publicUrl: string;
    /** This person's accounts with it, for a mail app (Gmail, Outlook). */
    mailAccounts?: MailAccount[];
    /** The provider whose built-in client it can sign in with (no developer credentials). */
    builtin: BuiltinProvider | null;
    /** A built-in sign-in needs the desktop app here (this server isn't on loopback). */
    needsLoopback: boolean;
  },
) {
  const { manager, usable, connection: c } = opts;
  const signIn = {
    builtin: opts.builtin,
    builtinName: opts.builtin ? PROVIDER_NAMES[opts.builtin] : null,
    needsLoopback: opts.builtin ? opts.needsLoopback : false,
  };
  const open = plugin.auth === 'none';
  const mail = mailProvider(plugin);
  if (mail) {
    // A mail app: several accounts per person, signed in through the mail sign-in.
    const accounts = opts.mailAccounts ?? [];
    const worst = accounts.find((a) => a.status !== 'connected');
    return {
      id: plugin.id,
      catalogKey: plugin.catalogKey,
      name: plugin.name,
      auth: plugin.auth,
      headerName: null,
      usableBy: plugin.usableBy,
      canUse: usable,
      status: accounts.length === 0 ? 'new' : (worst?.status ?? 'connected'),
      connected: accounts.length > 0,
      lastError: worst?.lastError ?? null,
      connectedAt: accounts[0]?.createdAt ?? null,
      tools: [],
      disabledTools: [],
      lastUsedAt: null,
      canSearch: accounts.some((a) => a.status === 'connected'),
      account: null,
      ...signIn,
      mail,
      accounts: accounts.map((a) => ({
        id: a.id,
        email: a.email,
        name: a.name,
        status: a.status,
        lastError: a.lastError,
        connectedAt: a.createdAt,
        emailVerified: a.emailVerified,
      })),
      ...(usable &&
        opts.publicUrl && {
          signInUrl: `${opts.publicUrl}${MAIL_START_PATH}?workspace=${plugin.workspaceId}&plugin=${plugin.id}`,
        }),
      ...(manager && {
        url: plugin.url,
        createdAt: plugin.createdAt,
        oauthClient: opts.client
          ? { clientId: opts.client.client.client_id, supplied: opts.client.supplied }
          : null,
      }),
    };
  }
  return {
    id: plugin.id,
    catalogKey: plugin.catalogKey,
    name: plugin.name,
    auth: plugin.auth,
    headerName: plugin.headerName,
    usableBy: plugin.usableBy,
    canUse: usable,
    // Its reachability (no sign-in), else this person's connection.
    status: open ? plugin.status : (c?.status ?? 'new'),
    connected: open ? plugin.status === 'connected' : c?.status === 'connected',
    lastError: open ? plugin.lastError : (c?.lastError ?? null),
    connectedAt: c?.createdAt ?? null,
    // Names and what they're for; their arguments' schemas are only in the developer tools.
    tools: plugin.tools
      .filter((t) => manager || !plugin.disabledTools.includes(t.name))
      .map(toolView),
    disabledTools: plugin.disabledTools,
    lastUsedAt: c?.lastUsedAt ?? null,
    canSearch:
      searchToolsFor(catalogApp(plugin.catalogKey), plugin.tools, plugin.disabledTools).length > 0,
    // Who signed in (as the app says), so people can see which account is connected.
    account: c?.identity
      ? {
          email: c.identity.email,
          emailVerified: c.identity.emailVerified,
        }
      : null,
    ...signIn,
    // Where to open the sign-in (in a browser signed in to Workspace).
    ...((plugin.auth === 'oauth' || (signIn.builtin && !signIn.needsLoopback)) &&
      usable &&
      opts.publicUrl && {
        signInUrl: `${opts.publicUrl}${START_PATH}?workspace=${plugin.workspaceId}&plugin=${plugin.id}`,
      }),
    ...(manager && {
      url: plugin.url,
      createdAt: plugin.createdAt,
      oauthClient: opts.client
        ? { clientId: opts.client.client.client_id, supplied: opts.client.supplied }
        : null,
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
      void fail(reply, 403, 'forbidden', 'Only owners and admins manage integrations.');
      return null;
    }
    return role;
  }

  const pluginError = (reply: FastifyReply, error: unknown) => {
    if (!(error instanceof PluginError)) throw error;
    const status = {
      not_found: 404,
      needs_auth: 409,
      needs_loopback: 409,
      refused: 403,
      failing: 502,
    }[error.code];
    return fail(reply, status, error.code, error.message);
  };

  /** The provider a plugin can sign in with using the server's built-in client. */
  const builtinOf = (p: Plugin): BuiltinProvider | null => {
    const mail = mailProvider(p);
    if (mail) {
      const provider = mail === 'gmail' ? 'google' : 'microsoft';
      return builtinClient(config, provider) ? provider : null;
    }
    return ctx.plugins.builtinFor(p);
  };

  /**
   * Start a person's OAuth sign-in: with the built-in client when the app has one and its
   * admins brought no client of their own (back to the desktop's loopback listener, or to
   * this server on loopback), else the app's own sign-in (dynamic registration, or theirs).
   */
  async function beginSignIn(
    workspaceId: string,
    plugin: Plugin,
    userId: string,
    port: number | null,
  ): Promise<{ authorizationUrl: string } | { tools: unknown[] }> {
    const builtin = ctx.plugins.builtinFor(plugin);
    const app = catalogApp(plugin.catalogKey);
    if (app?.signIn === 'builtin' && !builtin) {
      throw new PluginError(
        `${plugin.name} signs in with this server’s built-in sign-in, which it doesn’t have.`,
        'failing',
      );
    }
    const own =
      plugin.auth === 'oauth' && app?.signIn !== 'builtin'
        ? await ctx.plugins.oauthClient(workspaceId, plugin.id)
        : null;
    if (builtin && !own?.supplied) {
      const redirect = loopbackRedirect(config, CALLBACK_PATH, port);
      if (!redirect) {
        throw new PluginError(
          `Sign in to ${plugin.name} from the desktop app, or bring your own OAuth app (Settings → Integrations).`,
          'needs_loopback',
        );
      }
      return ctx.plugins.startBuiltinSignIn(workspaceId, plugin.id, userId, redirect);
    }
    return ctx.plugins.startSignIn(workspaceId, plugin.id, userId);
  }

  /** The workspace's integrations as this person sees them. */
  async function shown(workspaceId: string, userId: string, manager: boolean) {
    const plugins = await store.plugins.list(workspaceId);
    const mine = new Map(
      (await store.plugins.connectionsFor(workspaceId, userId)).map((c) => [c.pluginId, c]),
    );
    const mailAccounts = await store.mailAccounts.list(workspaceId, userId);
    const out = [];
    for (const p of plugins) {
      out.push(
        view(p, {
          manager,
          usable: await mayUse(ctx, p, userId),
          connection: mine.get(p.id) ?? null,
          client: manager ? await ctx.plugins.oauthClient(workspaceId, p.id) : null,
          publicUrl: config.publicUrl,
          mailAccounts: mailAccounts.filter((a) => a.pluginId === p.id),
          builtin: builtinOf(p),
          needsLoopback: !loopbackRedirect(config, CALLBACK_PATH, null),
        }),
      );
    }
    return out;
  }

  /** One integration as this person sees it. */
  async function one(workspaceId: string, pluginId: string, userId: string) {
    const list = await shown(workspaceId, userId, manages(await store.roleOf(workspaceId, userId)));
    return list.find((p) => p.id === pluginId) ?? null;
  }

  app.get<{ Params: Params }>(
    '/api/workspaces/:id/plugins',
    { preHandler: signedIn, schema: { params: { type: 'object', properties: { id: uuid } } } },
    async (request, reply) => {
      const userId = request.auth!.user.id;
      const role = await roleIn(request.params.id, userId, reply, false);
      if (!role) return reply;
      return {
        plugins: await shown(request.params.id, userId, manages(role)),
        canManage: manages(role),
        redirectUrl: ctx.plugins.redirectUrl,
        // Providers this server has built-in sign-in for (no developer credentials needed).
        builtinProviders: Object.keys(config.builtinOauth.clients),
        // Mail apps (Gmail, Outlook) sign in through their own redirect address.
        mailRedirectUrl: ctx.mail.redirectUrl,
      };
    },
  );

  app.post<{
    Params: Params;
    Body: {
      catalogKey?: string;
      name?: string;
      url?: string;
      auth?: 'none' | 'header' | 'oauth';
      headerName?: string;
      usableBy?: 'admins' | 'members';
      oauthClient?: ClientBody;
    };
  }>(
    '/api/workspaces/:id/plugins',
    {
      preHandler: signedIn,
      schema: {
        params: { type: 'object', properties: { id: uuid } },
        body: {
          type: 'object',
          additionalProperties: false,
          properties: {
            catalogKey: { type: 'string', maxLength: 64 },
            name,
            url: address,
            auth: { type: 'string', enum: ['none', 'header', 'oauth'] },
            headerName: { type: 'string', maxLength: 64 },
            usableBy,
            oauthClient,
          },
        },
      },
    },
    async (request, reply) => {
      const workspaceId = request.params.id;
      const userId = request.auth!.user.id;
      if (!(await roleIn(workspaceId, userId, reply, true))) return reply;
      const b = request.body;
      const existing = await store.plugins.list(workspaceId);
      if (existing.length >= MAX_PLUGINS) {
        return fail(reply, 400, 'too_many', `A workspace has at most ${MAX_PLUGINS} integrations.`);
      }
      let input: { name: string; url: string; auth: Plugin['auth']; headerName: string | null };
      const app = b.catalogKey ? catalogApp(b.catalogKey) : null;
      if (b.catalogKey) {
        if (!app) return fail(reply, 400, 'invalid_app', 'No such app in the directory.');
        // Another Workspace may be on more than once (other servers); the others once.
        if (app.url && existing.some((p) => p.catalogKey === app.key)) {
          return fail(reply, 400, 'exists', `${app.name} is on already.`);
        }
        const builtinReady = !!app.builtin && !!builtinClient(config, app.builtin.provider);
        if (app.signIn === 'builtin' && !builtinReady) {
          return fail(
            reply,
            400,
            'needs_builtin',
            `${app.name} signs in with this server’s ${PROVIDER_NAMES[app.builtin!.provider]} sign-in, which it doesn’t have yet (see Self-hosting: built-in sign-in).`,
          );
        }
        if (app.signIn === 'oauth-client' && !b.oauthClient && !builtinReady) {
          return fail(
            reply,
            400,
            'invalid_client',
            `${app.name} needs the client ID and secret you registered with it.`,
          );
        }
        if (!app.url && !b.url?.trim()) {
          return fail(reply, 400, 'invalid_url', `Give ${app.name}’s MCP address.`);
        }
        input = {
          name: b.name?.trim() || app.name,
          url: b.url?.trim() || app.url || '',
          auth: storedAuth(app),
          headerName: app.token?.header ?? null,
        };
      } else {
        if (!b.name?.trim() || !b.url || !b.auth) {
          return fail(reply, 400, 'invalid', 'Give its name, address and how it signs in.');
        }
        if (b.auth === 'header') {
          const headerProblem = headerNameProblem(b.headerName ?? '');
          if (headerProblem) return fail(reply, 400, 'invalid_header', headerProblem);
        }
        input = {
          name: b.name.trim(),
          url: b.url.trim(),
          auth: b.auth,
          headerName: b.auth === 'header' ? b.headerName! : null,
        };
      }
      const problem = pluginUrlProblem(input.url, config.plugins);
      if (problem) return fail(reply, 400, 'invalid_url', problem);
      const plugin = await store.plugins.create({
        workspaceId,
        catalogKey: app?.key ?? null,
        ...input,
        usableBy: b.usableBy ?? 'members',
        createdBy: userId,
      });
      if (b.oauthClient && plugin.auth === 'oauth') {
        await ctx.plugins.saveOauthClient(workspaceId, plugin.id, suppliedClient(b.oauthClient));
      }
      // Without a sign-in, see what it offers now (a failure is shown, not refused).
      if (plugin.auth === 'none') {
        await ctx.plugins.refresh(workspaceId, plugin.id, userId).catch(() => {});
      }
      return reply.code(201).send(await one(workspaceId, plugin.id, userId));
    },
  );

  app.patch<{
    Params: PluginParams;
    Body: {
      name?: string;
      url?: string;
      usableBy?: 'admins' | 'members';
      disabledTools?: string[];
      oauthClient?: ClientBody;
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
            url: address,
            usableBy,
            disabledTools: {
              type: 'array',
              maxItems: 200,
              items: { type: 'string', maxLength: 200 },
            },
            oauthClient,
          },
        },
      },
    },
    async (request, reply) => {
      const { id: workspaceId, pluginId } = request.params;
      const userId = request.auth!.user.id;
      if (!(await roleIn(workspaceId, userId, reply, true))) return reply;
      const b = request.body;
      if (b.url !== undefined) {
        const problem = pluginUrlProblem(b.url.trim(), config.plugins);
        if (problem) return fail(reply, 400, 'invalid_url', problem);
      }
      const plugin = await store.plugins.update(workspaceId, pluginId, {
        name: b.name?.trim(),
        url: b.url?.trim(),
        usableBy: b.usableBy,
        disabledTools: b.disabledTools && [...new Set(b.disabledTools)],
      });
      if (!plugin) return fail(reply, 404, 'not_found', 'No such integration.');
      if (b.oauthClient !== undefined) {
        if (plugin.auth !== 'oauth') {
          return fail(reply, 400, 'invalid_client', 'This integration doesn’t sign in with OAuth.');
        }
        await ctx.plugins.saveOauthClient(
          workspaceId,
          pluginId,
          b.oauthClient && suppliedClient(b.oauthClient),
        );
      }
      return one(workspaceId, pluginId, userId);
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
        return fail(reply, 404, 'not_found', 'No such integration.');
      }
      return { ok: true };
    },
  );

  // Running tools from pages and Quick find reaches other apps: a few a second per person.
  const runLimit = new RateLimiter(1, 10);
  const searchLimit = new RateLimiter(2, 10);
  const limited = (reply: FastifyReply, limiter: RateLimiter, userId: string) => {
    const wait = limiter.take(userId);
    if (!wait) return false;
    void reply
      .code(429)
      .header('retry-after', String(wait))
      .send({ error: 'rate_limited', message: 'Too many calls to other apps; wait a moment.' });
    return true;
  };

  app.post<{
    Params: PluginParams;
    Body: { tool: string; arguments?: Record<string, unknown> };
  }>(
    '/api/workspaces/:id/plugins/:pluginId/run',
    {
      preHandler: signedIn,
      schema: {
        params: { type: 'object', properties: { id: uuid, pluginId: uuid } },
        body: {
          type: 'object',
          required: ['tool'],
          additionalProperties: false,
          properties: {
            tool: { type: 'string', minLength: 1, maxLength: 200 },
            arguments: { type: 'object', maxProperties: 50 },
          },
        },
      },
    },
    async (request, reply) => {
      const { id: workspaceId, pluginId } = request.params;
      const userId = request.auth!.user.id;
      if (!(await roleIn(workspaceId, userId, reply, false))) return reply;
      const plugin = await store.plugins.get(workspaceId, pluginId);
      if (!plugin) return fail(reply, 404, 'not_found', 'No such integration.');
      if (!(await mayUse(ctx, plugin, userId))) {
        return fail(reply, 403, 'forbidden', `Only owners and admins use ${plugin.name}.`);
      }
      const tool = plugin.tools.find((t) => t.name === request.body.tool);
      if (!tool || plugin.disabledTools.includes(tool.name)) {
        return fail(reply, 404, 'not_found', `${plugin.name} has no tool ${request.body.tool}.`);
      }
      // Only what reads: a tool that changes things belongs in a button the person sets up.
      if (!tool.readOnly) {
        return fail(
          reply,
          403,
          'not_read_only',
          `${tool.name} can change things in ${plugin.name}: use it in a button or an automation.`,
        );
      }
      if (limited(reply, runLimit, userId)) return reply;
      try {
        const answer = await ctx.plugins.call(
          workspaceId,
          pluginId,
          userId,
          tool.name,
          request.body.arguments ?? {},
        );
        if (answer.isError) {
          return fail(reply, 502, 'failing', `${tool.name} failed: ${answer.text.slice(0, 300)}`);
        }
        return {
          text: answer.text,
          structured: answer.structured,
          markdown: answerMarkdown(answer.structured, answer.text).slice(0, 50_000),
        };
      } catch (error) {
        return pluginError(reply, error);
      }
    },
  );

  app.get<{ Params: Params; Querystring: { q: string; plugin?: string } }>(
    '/api/workspaces/:id/plugins/search',
    {
      preHandler: signedIn,
      schema: {
        params: { type: 'object', properties: { id: uuid } },
        querystring: {
          type: 'object',
          required: ['q'],
          properties: {
            q: { type: 'string', minLength: 1, maxLength: 200 },
            // One app only (the insert dialog's search); else every app.
            plugin: uuid,
          },
        },
      },
    },
    async (request, reply) => {
      const workspaceId = request.params.id;
      const userId = request.auth!.user.id;
      if (!(await roleIn(workspaceId, userId, reply, false))) return reply;
      const q = request.query.q.trim();
      if (!q) return { results: [], failed: [] };
      if (limited(reply, searchLimit, userId)) return reply;
      // The same search as the picker's (`connected/search`), as one list for Quick find.
      const { groups, failed, searched } = await searchConnected(ctx, workspaceId, userId, q, {
        plugin: request.query.plugin,
      });
      for (const p of searched) await audit(ctx, { plugin: p, userId, action: 'search' });
      const results = groups.flatMap((g) =>
        g.items.map((item) => ({
          pluginId: g.pluginId,
          app: g.app,
          catalogKey: g.catalogKey,
          title: item.title,
          url: item.url,
          kind: item.type,
          subtitle: item.subtitle,
          snippet: null,
        })),
      );
      return { results, failed };
    },
  );

  app.post<{ Params: Params; Body: { url: string } }>(
    '/api/workspaces/:id/plugins/preview',
    {
      preHandler: signedIn,
      schema: {
        params: { type: 'object', properties: { id: uuid } },
        body: {
          type: 'object',
          required: ['url'],
          additionalProperties: false,
          properties: { url: { type: 'string', minLength: 1, maxLength: 2048 } },
        },
      },
    },
    async (request, reply) => {
      const workspaceId = request.params.id;
      const userId = request.auth!.user.id;
      if (!(await roleIn(workspaceId, userId, reply, false))) return reply;
      const { url } = request.body;
      if (!/^https?:\/\//i.test(url)) return { preview: null };
      const mine = new Map(
        (await store.plugins.connectionsFor(workspaceId, userId)).map((c) => [c.pluginId, c]),
      );
      for (const p of await store.plugins.list(workspaceId)) {
        const connected =
          p.auth === 'none' ? p.status === 'connected' : mine.get(p.id)?.status === 'connected';
        if (!connected) continue;
        const how = previewCallFor(catalogApp(p.catalogKey), p.url, url, p.tools, p.disabledTools);
        if (!how || !(await mayUse(ctx, p, userId))) continue;
        if (limited(reply, searchLimit, userId)) return reply;
        try {
          const answer = await Promise.race([
            ctx.plugins.call(workspaceId, p.id, userId, how.tool, how.args),
            new Promise<never>((_, reject) =>
              setTimeout(
                () => reject(new PluginError('It took too long', 'failing')),
                PREVIEW_TIMEOUT_MS,
              ).unref(),
            ),
          ]);
          const read = answer.isError ? null : previewFrom(answer.structured, answer.text);
          await audit(ctx, { plugin: p, userId, action: 'preview' });
          if (read) {
            return {
              preview: { url, ...read, image: null, icon: null, siteName: p.name },
            };
          }
        } catch (error) {
          if (!(error instanceof PluginError)) throw error;
        }
        // That app couldn't: the plain web preview instead.
        return { preview: null };
      }
      return { preview: null };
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

  app.post<{
    Params: PluginParams;
    Body: { token?: string; browser?: boolean; desktopPort?: number } | undefined;
  }>(
    '/api/workspaces/:id/plugins/:pluginId/connect',
    {
      preHandler: signedIn,
      schema: {
        params: { type: 'object', properties: { id: uuid, pluginId: uuid } },
        body: {
          type: ['object', 'null'],
          additionalProperties: false,
          properties: {
            // Bring your own: a token pasted in (Advanced).
            token: { type: 'string', minLength: 1, maxLength: 4096 },
            // Sign in with the browser (the built-in client), even if a token is kept.
            browser: { type: 'boolean' },
            // The desktop app's loopback listener the sign-in comes back to.
            desktopPort,
          },
        },
      },
    },
    async (request, reply) => {
      const { id: workspaceId, pluginId } = request.params;
      const userId = request.auth!.user.id;
      if (!(await roleIn(workspaceId, userId, reply, false))) return reply;
      const plugin = await store.plugins.get(workspaceId, pluginId);
      if (!plugin) return fail(reply, 404, 'not_found', 'No such integration.');
      if (!(await mayUse(ctx, plugin, userId))) {
        return fail(reply, 403, 'forbidden', `Only owners and admins use ${plugin.name}.`);
      }
      const port = request.body?.desktopPort ?? null;
      if (mailProvider(plugin)) {
        if (port) {
          // The desktop app: back to its listener, then handed over at loopback-finish.
          try {
            return {
              authorizationUrl: await ctx.mail.startSignIn(workspaceId, pluginId, userId, port),
            };
          } catch (error) {
            if (!(error instanceof MailProblem)) throw error;
            return fail(reply, MAIL_STATUS[error.code], error.code, error.message);
          }
        }
        // In a browser (the link sets that browser's sign-in cookie).
        return {
          authorizationUrl: `${config.publicUrl}${MAIL_START_PATH}?workspace=${workspaceId}&plugin=${pluginId}`,
        };
      }
      try {
        const token = request.body?.token;
        const known =
          plugin.auth === 'header' && !token
            ? await store.plugins.connection(pluginId, userId)
            : null;
        // A token-signed app with a built-in client (GitHub): the browser sign-in, unless a
        // token was pasted, or one is kept and the person only wants its tools listed again.
        const builtinHeader =
          plugin.auth === 'header' &&
          !token &&
          !!ctx.plugins.builtinFor(plugin) &&
          (request.body?.browser || !!port || !known?.secret);
        if (builtinHeader) {
          const started = await beginSignIn(workspaceId, plugin, userId, port);
          if ('authorizationUrl' in started) {
            if (!port) bindState(reply, started.authorizationUrl);
            return { authorizationUrl: started.authorizationUrl };
          }
        } else if (plugin.auth === 'header') {
          if (!token) {
            if (!known?.secret) {
              return fail(reply, 400, 'invalid_token', `Paste your ${plugin.name} token.`);
            }
            await ctx.plugins.refresh(workspaceId, pluginId, userId);
          } else {
            const value = tokenHeaderValue(catalogApp(plugin.catalogKey), token);
            await ctx.plugins.saveToken(workspaceId, pluginId, userId, value);
          }
        } else {
          const started = await beginSignIn(workspaceId, plugin, userId, port);
          if ('authorizationUrl' in started) {
            // Back to this browser (a cookie says so); the desktop app checks its own state.
            if (!port) bindState(reply, started.authorizationUrl);
            return { authorizationUrl: started.authorizationUrl };
          }
        }
        return await one(workspaceId, pluginId, userId);
      } catch (error) {
        return pluginError(reply, error);
      }
    },
  );

  app.delete<{ Params: PluginParams }>(
    '/api/workspaces/:id/plugins/:pluginId/connection',
    {
      preHandler: signedIn,
      schema: { params: { type: 'object', properties: { id: uuid, pluginId: uuid } } },
    },
    async (request, reply) => {
      const { id: workspaceId, pluginId } = request.params;
      const userId = request.auth!.user.id;
      if (!(await roleIn(workspaceId, userId, reply, false))) return reply;
      const plugin = await store.plugins.get(workspaceId, pluginId);
      if (!plugin) return fail(reply, 404, 'not_found', 'No such integration.');
      // Disconnect & revoke: the app is told to forget the sign-in where it can.
      let revoked: Awaited<ReturnType<typeof ctx.plugins.revoke>> = 'none';
      const known = await store.plugins.connection(pluginId, userId);
      const account = known?.connection.identity?.email ?? null;
      if (known?.secret) revoked = await ctx.plugins.revoke(workspaceId, pluginId, userId);
      await store.plugins.deleteConnection(pluginId, userId);
      if (known) {
        await audit(ctx, {
          plugin,
          userId,
          account,
          action: revoked === 'revoked' ? 'revoked' : 'disconnected',
          detail: REVOKE_WORDS[revoked],
        });
      }
      // A mail app: all of this person's accounts with it.
      if (mailProvider(plugin)) {
        for (const a of await store.mailAccounts.list(workspaceId, userId)) {
          if (a.pluginId !== pluginId) continue;
          const outcome = await ctx.mail.revoke(workspaceId, userId, a.id);
          await audit(ctx, {
            plugin,
            userId,
            account: a.email,
            action: outcome === 'revoked' ? 'revoked' : 'disconnected',
            detail: REVOKE_WORDS[outcome],
          });
          if (outcome !== 'none') revoked = outcome;
        }
        await store.mailAccounts.deleteFor(pluginId, userId);
      }
      return { ok: true, revoked };
    },
  );

  /**
   * The desktop app's loopback listener got the sign-in's code back (its state checked
   * there): it hands it over here, as the person who started it.
   */
  app.post<{ Params: Params; Body: { state: string; code: string } }>(
    '/api/workspaces/:id/plugins/oauth/loopback-finish',
    {
      preHandler: signedIn,
      config: { rateLimit: { max: 30, timeWindow: '1 minute' } },
      schema: {
        params: { type: 'object', properties: { id: uuid } },
        body: {
          type: 'object',
          required: ['state', 'code'],
          additionalProperties: false,
          properties: {
            state: { type: 'string', minLength: 16, maxLength: 200 },
            code: { type: 'string', minLength: 1, maxLength: 4096 },
          },
        },
      },
    },
    async (request, reply) => {
      const workspaceId = request.params.id;
      const userId = request.auth!.user.id;
      if (!(await roleIn(workspaceId, userId, reply, false))) return reply;
      const { state, code } = request.body;
      const expected = { userId, desktop: true };
      if (await store.mailAccounts.hasSignIn(state)) {
        try {
          const { plugin, email } = await ctx.mail.finishSignIn(state, code, expected);
          return { ok: true, pluginId: plugin.id, app: plugin.name, account: email };
        } catch (error) {
          if (!(error instanceof MailProblem)) throw error;
          return fail(reply, MAIL_STATUS[error.code], error.code, error.message);
        }
      }
      try {
        const { plugin } = await ctx.plugins.finishSignIn(state, code, expected);
        const identity = (await store.plugins.connection(plugin.id, userId))?.connection.identity;
        return {
          ok: true,
          pluginId: plugin.id,
          app: plugin.name,
          account: identity?.email ?? null,
        };
      } catch (error) {
        return pluginError(reply, error);
      }
    },
  );

  /**
   * An app's tools with their arguments' schemas: for the developer tools and the button and
   * automation step editors, never the default views.
   */
  app.get<{ Params: PluginParams }>(
    '/api/workspaces/:id/plugins/:pluginId/tools',
    {
      preHandler: signedIn,
      schema: { params: { type: 'object', properties: { id: uuid, pluginId: uuid } } },
    },
    async (request, reply) => {
      const { id: workspaceId, pluginId } = request.params;
      const userId = request.auth!.user.id;
      const role = await roleIn(workspaceId, userId, reply, false);
      if (!role) return reply;
      const plugin = await store.plugins.get(workspaceId, pluginId);
      if (!plugin || !(await mayUse(ctx, plugin, userId))) {
        return fail(reply, 404, 'not_found', 'No such integration.');
      }
      const manager = manages(role);
      return {
        tools: plugin.tools.filter((t) => manager || !plugin.disabledTools.includes(t.name)),
      };
    },
  );

  /**
   * Start an OAuth sign-in from a link opened in a browser (the apps open it there, the
   * desktop app in the default browser): signed in to Workspace in that browser, as someone
   * who may use the integration, it goes on to the other app's sign-in (their own account),
   * and comes back to this browser.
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
      const found =
        workspace && plugin && ids.test(workspace) && ids.test(plugin)
          ? await store.plugins.get(workspace, plugin)
          : null;
      if (!found || !(await mayUse(ctx, found, auth.user.id))) {
        return donePage(
          reply,
          403,
          'Sign-in not started',
          'You may not use this integration in that workspace.',
        );
      }
      if (mailProvider(found)) {
        return reply.redirect(`${MAIL_START_PATH}?workspace=${workspace}&plugin=${plugin}`, 302);
      }
      try {
        const started = await beginSignIn(workspace!, found, auth.user.id, null);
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
          'This sign-in wasn’t started in this browser, or it expired. Start it again from Settings → Integrations.',
        );
      }
      if (error || typeof code !== 'string' || !code) {
        const pending = await store.plugins.finishSignIn(state);
        if (pending) {
          await store.plugins.setConnectionStatus(
            pending.plugin.id,
            pending.userId,
            'needs_auth',
            `Sign-in refused: ${String(error ?? 'no code').slice(0, 200)}`,
          );
        }
        return donePage(reply, 400, 'Sign-in not finished', 'The app didn’t allow the sign-in.');
      }
      try {
        const { plugin } = await ctx.plugins.finishSignIn(state, code);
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
