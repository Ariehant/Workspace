/**
 * Mail in the Inbox: a person's Gmail and Outlook accounts, connected in Settings →
 * Integrations (to a mail app its admins turned on), read and answered here.
 *
 * - `GET /api/workspaces/:id/mail/accounts`: one's accounts, and the mail apps one may add
 *   accounts to.
 * - `DELETE /mail/accounts/:accountId`: disconnect one.
 * - `GET /mail/threads?account=<id>|all&cursor=&q=`: an account's inbox, or all of them at
 *   once (newest first; an account that fails is reported, the others still shown).
 * - `GET /mail/accounts/:accountId/threads/:threadId`: a conversation.
 * - `POST …/threads/:threadId/reply` `{text, all?}`, `…/archive`, `…/read` `{read}`.
 * - `POST /mail/accounts/:accountId/send` `{to, cc?, subject, text}`: a new message.
 * - `GET /api/mail/oauth/start` and `/callback`: signing an account in, in the browser that
 *   started it (a cookie says so).
 */
import { catalogApp } from '@workspace/core';
import {
  mergeThreads,
  parseAddresses,
  type AccountThread,
  type MailAddress,
} from '@workspace/mail';
import type { FastifyInstance, FastifyReply } from 'fastify';
import { createHash, timingSafeEqual } from 'node:crypto';
import { authenticate, fail, requireUser } from '../auth/context';
import type { ServerContext } from '../context';
import { audit, REVOKE_WORDS } from '../connected/audit';
import { mayUse } from '../plugins/run';
import { MAIL_CALLBACK_PATH, MAIL_START_PATH, MailProblem, mailProvider } from './service';

/** What the activity log says revoking managed. */
const uuid = { type: 'string', format: 'uuid' } as const;
const threadId = { type: 'string', minLength: 1, maxLength: 512 } as const;
const STATE_COOKIE = 'ws_mail_signin';
const MAX_ACCOUNTS = 20;

type Params = { id: string };
type AccountParams = { id: string; accountId: string };
type ThreadParams = AccountParams & { threadId: string };

const escapeHtml = (text: string) => text.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const digest = (s: string) => createHash('sha256').update(s).digest();

/** The unified view's cursor: each account's own (null once it has no more). */
const encodeCursor = (next: Record<string, string | null>) =>
  Object.values(next).some((c) => c !== null)
    ? Buffer.from(JSON.stringify(next)).toString('base64url')
    : null;
function decodeCursor(cursor: string | undefined): Record<string, string | null> | null {
  if (!cursor) return null;
  try {
    const value = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as unknown;
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
    const out: Record<string, string | null> = {};
    for (const [k, v] of Object.entries(value)) {
      if (typeof v === 'string' || v === null) out[k] = v;
    }
    return out;
  } catch {
    return null;
  }
}

/** Addresses typed in a field (`a@x.com, Bo <b@y.org>`). */
const addresses = (value: string | undefined): MailAddress[] => parseAddresses(value ?? '');

export function mailRoutes(app: FastifyInstance, ctx: ServerContext) {
  const { store, config } = ctx;
  const signedIn = requireUser(ctx);

  async function member(
    workspaceId: string,
    userId: string,
    reply: FastifyReply,
  ): Promise<boolean> {
    const role = await store.roleOf(workspaceId, userId);
    if (!role || role === 'bot' || role === 'guest') {
      void fail(reply, 404, 'not_found', 'No such workspace.');
      return false;
    }
    return true;
  }

  const problem = (reply: FastifyReply, error: unknown) => {
    if (!(error instanceof MailProblem)) throw error;
    const status = {
      not_found: 404,
      forbidden: 403,
      needs_auth: 409,
      invalid: 400,
      failing: 502,
      needs_loopback: 409,
      refused: 403,
    }[error.code];
    return fail(reply, status, error.code, error.message);
  };

  /** One's accounts as the apps show them. */
  async function accounts(workspaceId: string, userId: string) {
    const plugins = await store.plugins.list(workspaceId);
    const usable = new Map<string, (typeof plugins)[number]>();
    for (const p of plugins) {
      if (mailProvider(p) && (await mayUse(ctx, p, userId))) usable.set(p.id, p);
    }
    const list = (await store.mailAccounts.list(workspaceId, userId)).filter((a) =>
      usable.has(a.pluginId),
    );
    return {
      accounts: list.map((a) => ({
        id: a.id,
        pluginId: a.pluginId,
        provider: mailProvider(a)!,
        appName: usable.get(a.pluginId)!.name,
        email: a.email,
        name: a.name,
        status: a.status,
        lastError: a.lastError,
        connectedAt: a.createdAt,
        emailVerified: a.emailVerified,
      })),
      // The mail apps one may add accounts to (in Settings → Integrations).
      apps: [...usable.values()].map((p) => ({
        pluginId: p.id,
        provider: mailProvider(p)!,
        name: p.name,
        signInUrl: `${config.publicUrl}${MAIL_START_PATH}?workspace=${p.workspaceId}&plugin=${p.id}`,
      })),
    };
  }

  app.get<{ Params: Params }>(
    '/api/workspaces/:id/mail/accounts',
    { preHandler: signedIn, schema: { params: { type: 'object', properties: { id: uuid } } } },
    async (request, reply) => {
      const userId = request.auth!.user.id;
      if (!(await member(request.params.id, userId, reply))) return reply;
      return accounts(request.params.id, userId);
    },
  );

  app.delete<{ Params: AccountParams }>(
    '/api/workspaces/:id/mail/accounts/:accountId',
    {
      preHandler: signedIn,
      schema: { params: { type: 'object', properties: { id: uuid, accountId: uuid } } },
    },
    async (request, reply) => {
      const { id, accountId } = request.params;
      const userId = request.auth!.user.id;
      if (!(await member(id, userId, reply))) return reply;
      const found = await store.mailAccounts.get(id, userId, accountId);
      if (!found) return fail(reply, 404, 'not_found', 'No such mail account.');
      // Disconnect & revoke: the provider forgets the sign-in where it can, then it's gone here.
      const revoked = await ctx.mail.revoke(id, userId, accountId);
      await store.mailAccounts.delete(id, userId, accountId);
      const plugin = await store.plugins.get(id, found.account.pluginId);
      if (plugin) {
        await audit(ctx, {
          plugin,
          userId,
          account: found.account.email,
          action: revoked === 'revoked' ? 'revoked' : 'disconnected',
          detail: REVOKE_WORDS[revoked],
        });
      }
      return { ok: true, revoked };
    },
  );

  app.get<{ Params: Params; Querystring: { account?: string; cursor?: string; q?: string } }>(
    '/api/workspaces/:id/mail/threads',
    {
      preHandler: signedIn,
      config: { rateLimit: { max: 120, timeWindow: '1 minute' } },
      schema: {
        params: { type: 'object', properties: { id: uuid } },
        querystring: {
          type: 'object',
          properties: {
            account: { type: 'string', maxLength: 64 },
            cursor: { type: 'string', maxLength: 8192 },
            q: { type: 'string', maxLength: 500 },
          },
        },
      },
    },
    async (request, reply) => {
      const workspaceId = request.params.id;
      const userId = request.auth!.user.id;
      if (!(await member(workspaceId, userId, reply))) return reply;
      const { account = 'all', cursor, q } = request.query;
      if (account !== 'all') {
        try {
          const { api } = await ctx.mail.open(workspaceId, userId, account);
          const page = await api.threads({ cursor: cursor || null, query: q });
          return {
            threads: page.threads.map((t): AccountThread => ({ ...t, account })),
            next: page.next,
            problems: [],
          };
        } catch (error) {
          return problem(reply, error);
        }
      }
      // All accounts: each one's next page, merged.
      const { accounts: mine } = await accounts(workspaceId, userId);
      const cursors = decodeCursor(cursor);
      const targets = mine.filter((a) => !cursors || (a.id in cursors && cursors[a.id] !== null));
      const problems: { account: string; email: string; code: string; message: string }[] = [];
      const pages = await Promise.all(
        targets.map(async (a) => {
          try {
            const { api } = await ctx.mail.open(workspaceId, userId, a.id);
            return {
              account: a.id,
              page: await api.threads({ cursor: cursors?.[a.id] ?? null, query: q }),
            };
          } catch (error) {
            if (!(error instanceof MailProblem)) throw error;
            problems.push({
              account: a.id,
              email: a.email,
              code: error.code,
              message: error.message,
            });
            return null;
          }
        }),
      );
      const merged = mergeThreads(pages.filter((p) => p !== null));
      return { threads: merged.threads, next: encodeCursor(merged.next), problems };
    },
  );

  app.get<{ Params: ThreadParams }>(
    '/api/workspaces/:id/mail/accounts/:accountId/threads/:threadId',
    {
      preHandler: signedIn,
      schema: { params: { type: 'object', properties: { id: uuid, accountId: uuid, threadId } } },
    },
    async (request, reply) => {
      const { id, accountId, threadId: thread } = request.params;
      const userId = request.auth!.user.id;
      if (!(await member(id, userId, reply))) return reply;
      try {
        const { api } = await ctx.mail.open(id, userId, accountId);
        return { thread: await api.thread(thread) };
      } catch (error) {
        return problem(reply, error);
      }
    },
  );

  /** A change to a thread: reply, archive, read or unread. */
  function threadAction<B>(
    path: string,
    body: Record<string, unknown>,
    run: (
      api: Awaited<ReturnType<typeof ctx.mail.open>>['api'],
      threadId: string,
      body: B,
    ) => Promise<void>,
  ) {
    app.post<{ Params: ThreadParams; Body: B }>(
      `/api/workspaces/:id/mail/accounts/:accountId/threads/:threadId/${path}`,
      {
        preHandler: signedIn,
        config: { rateLimit: { max: 60, timeWindow: '1 minute' } },
        schema: {
          params: { type: 'object', properties: { id: uuid, accountId: uuid, threadId } },
          body: { type: 'object', additionalProperties: false, ...body },
        },
      },
      async (request, reply) => {
        const { id, accountId, threadId: thread } = request.params;
        const userId = request.auth!.user.id;
        if (!(await member(id, userId, reply))) return reply;
        try {
          const { api } = await ctx.mail.open(id, userId, accountId);
          await run(api, thread, request.body as B);
          return { ok: true };
        } catch (error) {
          return problem(reply, error);
        }
      },
    );
  }

  threadAction<{ text: string; all?: boolean }>(
    'reply',
    {
      required: ['text'],
      properties: {
        text: { type: 'string', minLength: 1, maxLength: 100_000 },
        all: { type: 'boolean' },
      },
    },
    (api, thread, b) => api.reply(thread, { text: b.text, all: b.all }),
  );
  threadAction<Record<string, never>>('archive', { properties: {} }, (api, thread) =>
    api.archive(thread),
  );
  threadAction<{ read: boolean }>(
    'read',
    { required: ['read'], properties: { read: { type: 'boolean' } } },
    (api, thread, b) => api.markRead(thread, b.read),
  );

  app.post<{
    Params: AccountParams;
    Body: { to: string; cc?: string; subject: string; text: string };
  }>(
    '/api/workspaces/:id/mail/accounts/:accountId/send',
    {
      preHandler: signedIn,
      config: { rateLimit: { max: 30, timeWindow: '1 minute' } },
      schema: {
        params: { type: 'object', properties: { id: uuid, accountId: uuid } },
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['to', 'subject', 'text'],
          properties: {
            to: { type: 'string', minLength: 3, maxLength: 4000 },
            cc: { type: 'string', maxLength: 4000 },
            subject: { type: 'string', maxLength: 998 },
            text: { type: 'string', minLength: 1, maxLength: 100_000 },
          },
        },
      },
    },
    async (request, reply) => {
      const { id, accountId } = request.params;
      const userId = request.auth!.user.id;
      if (!(await member(id, userId, reply))) return reply;
      const b = request.body;
      const to = addresses(b.to);
      const cc = addresses(b.cc);
      if (to.length === 0) return fail(reply, 400, 'invalid', 'Add someone to send it to.');
      if (to.length + cc.length > 100)
        return fail(reply, 400, 'invalid', 'Send it to at most 100 people.');
      try {
        const { api } = await ctx.mail.open(id, userId, accountId);
        await api.send({ to, cc, subject: b.subject, text: b.text });
        return { ok: true };
      } catch (error) {
        return problem(reply, error);
      }
    },
  );

  // --- Signing an account in ---------------------------------------------------------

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
      .clearCookie(STATE_COOKIE, { path: MAIL_CALLBACK_PATH })
      .send(
        `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width">` +
          `<title>${escapeHtml(title)}</title>` +
          `<body style="font:15px/1.5 system-ui,sans-serif;max-width:30rem;margin:10vh auto;padding:0 1rem;color:#1f2328">` +
          `<h1 style="font-size:1.3rem">${escapeHtml(title)}</h1><p>${escapeHtml(text)}</p>` +
          `<p><a href="${escapeHtml(config.publicUrl)}/">Back to Workspace</a></p>`,
      );

  app.get<{ Querystring: { workspace?: string; plugin?: string } }>(
    MAIL_START_PATH,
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
      if (!workspace || !plugin || !ids.test(workspace) || !ids.test(plugin)) {
        return donePage(reply, 400, 'Sign-in not started', 'This sign-in link isn’t complete.');
      }
      const role = await store.roleOf(workspace, auth.user.id);
      if (!role || role === 'bot' || role === 'guest') {
        return donePage(reply, 403, 'Sign-in not started', 'You aren’t in that workspace.');
      }
      if ((await store.mailAccounts.list(workspace, auth.user.id)).length >= MAX_ACCOUNTS) {
        return donePage(
          reply,
          400,
          'Sign-in not started',
          `You can connect up to ${MAX_ACCOUNTS} mail accounts.`,
        );
      }
      try {
        const url = await ctx.mail.startSignIn(workspace, plugin, auth.user.id);
        reply.setCookie(STATE_COOKIE, new URL(url).searchParams.get('state') ?? '', {
          path: MAIL_CALLBACK_PATH,
          httpOnly: true,
          // Sent on the sign-in's way back (a top-level navigation from Google or Microsoft).
          sameSite: 'lax',
          secure: config.publicUrl.startsWith('https:'),
          maxAge: 10 * 60,
        });
        return reply.redirect(url, 302);
      } catch (error) {
        if (!(error instanceof MailProblem)) throw error;
        return donePage(reply, 400, 'Sign-in not started', error.message);
      }
    },
  );

  app.get<{ Querystring: { code?: string; state?: string; error?: string } }>(
    MAIL_CALLBACK_PATH,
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
        await store.mailAccounts.finishSignIn(state);
        return donePage(
          reply,
          400,
          'Sign-in not finished',
          'The account didn’t allow the sign-in.',
        );
      }
      try {
        const { plugin, email } = await ctx.mail.finishSignIn(state, code);
        const name = catalogApp(plugin.catalogKey)?.name ?? plugin.name;
        return donePage(
          reply,
          200,
          `Connected ${email}`,
          `Its ${name} mail is in your Inbox now. You can close this tab and go back to Workspace.`,
        );
      } catch (e) {
        if (!(e instanceof MailProblem)) throw e;
        return donePage(reply, 400, 'Sign-in not finished', e.message);
      }
    },
  );
}
