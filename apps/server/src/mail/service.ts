/**
 * Mail accounts for the Inbox: signing a Gmail or Outlook account in to a workspace's mail
 * integration (OAuth with PKCE, with the client its admins registered, else the server's
 * built-in one for Google or Microsoft, which comes back to a loopback address), checking
 * who the account is, keeping its tokens sealed, refreshing them, and the account's mail API.
 *
 * Mail apps aren't MCP servers: they're read and sent with the vendors' own APIs
 * (`@workspace/mail`), and a person may connect several accounts to one of them.
 */
import { catalogApp } from '@workspace/core';
import {
  MailError,
  authorizationUrl,
  isEmail,
  mailApi,
  pkce,
  refreshTokens,
  type MailApi,
  type MailProviderId,
  type MailTokens,
} from '@workspace/mail';
import type { MailAccount, Plugin } from '@workspace/storage-remote';
import { randomBytes } from 'node:crypto';
import type { ServerContext } from '../context';
import { audit } from '../connected/audit';
import {
  BuiltinError,
  builtinClient,
  exchangeCode,
  identityOf,
  isDesktopRedirect,
  loopbackRedirect,
  revokeBuiltin,
} from '../connected/builtin';
import { guardedFetch } from '../plugins/net';
import { mayUse } from '../plugins/run';
import { seal, unseal } from '../plugins/secrets';

export const MAIL_START_PATH = '/api/mail/oauth/start';
export const MAIL_CALLBACK_PATH = '/api/mail/oauth/callback';

/** Why mail can't be reached; `code` decides the HTTP status. */
export class MailProblem extends Error {
  constructor(
    message: string,
    readonly code:
      | 'not_found'
      | 'forbidden'
      | 'needs_auth'
      | 'invalid'
      | 'failing'
      | 'needs_loopback'
      | 'refused',
  ) {
    super(message);
    this.name = 'MailProblem';
  }
}

/** Is this integration a mail app, and which? */
export const mailProvider = (plugin: Pick<Plugin, 'catalogKey'>): MailProviderId | null =>
  catalogApp(plugin.catalogKey)?.mail ?? null;

/** The provider whose built-in client a mail app signs in with. */
const BUILTIN = { gmail: 'google', outlook: 'microsoft' } as const;

export class MailService {
  readonly redirectUrl: string;
  private readonly fetch: typeof fetch;
  /** One refresh at a time per account (several requests may find its token expired). */
  private readonly refreshing = new Map<string, Promise<MailTokens>>();

  constructor(private readonly ctx: ServerContext) {
    this.redirectUrl = `${ctx.config.publicUrl}${MAIL_CALLBACK_PATH}`;
    this.fetch = guardedFetch(ctx.config.plugins) as typeof fetch;
  }

  /** The client a mail app signs in with: its admins' own, else the built-in one. */
  private async client(plugin: Plugin) {
    const stored = await this.ctx.plugins.oauthClient(plugin.workspaceId, plugin.id);
    const clientId = stored?.client.client_id;
    if (clientId) {
      return { clientId, clientSecret: stored.client.client_secret, builtin: false };
    }
    const provider = mailProvider(plugin);
    const builtin = provider && builtinClient(this.ctx.config, BUILTIN[provider]);
    if (builtin) {
      return {
        clientId: builtin.clientId,
        clientSecret: builtin.clientSecret ?? undefined,
        builtin: true,
      };
    }
    throw new MailProblem(
      `${plugin.name} needs a client: its admins can bring their own OAuth app (Settings → Integrations).`,
      'invalid',
    );
  }

  /**
   * Begin signing an account in: where to send the browser. With its admins' client it comes
   * back to this server (a cookie says which browser); with the built-in client, to a
   * loopback address: the desktop app's listener (`desktopPort`), or this server on loopback.
   */
  async startSignIn(
    workspaceId: string,
    pluginId: string,
    userId: string,
    desktopPort?: number | null,
  ): Promise<string> {
    const plugin = await this.ctx.store.plugins.get(workspaceId, pluginId);
    const provider = plugin && mailProvider(plugin);
    if (!plugin || !provider) throw new MailProblem('No such mail integration.', 'not_found');
    if (!(await mayUse(this.ctx, plugin, userId))) {
      throw new MailProblem(`Only owners and admins use ${plugin.name}.`, 'forbidden');
    }
    const client = await this.client(plugin);
    const redirectUri = client.builtin
      ? loopbackRedirect(this.ctx.config, MAIL_CALLBACK_PATH, desktopPort)
      : this.redirectUrl;
    if (!redirectUri) {
      throw new MailProblem(
        `Sign in to ${plugin.name} from the desktop app, or bring your own OAuth app (Settings → Integrations).`,
        'needs_loopback',
      );
    }
    const { verifier, challenge } = await pkce();
    const state = randomBytes(32).toString('base64url');
    await this.ctx.store.mailAccounts.startSignIn({
      pluginId,
      userId,
      state,
      // Sealed like every other secret, even for the ten minutes it's kept.
      verifier: seal(verifier, this.ctx.config.plugins.secretsKey),
      redirectUri,
    });
    return authorizationUrl(provider, {
      clientId: client.clientId,
      redirectUri,
      state,
      challenge,
      endpoints: this.ctx.config.mail[provider],
    });
  }

  /**
   * Finish a sign-in: check who the account is (its provider id, and that the provider says
   * its address is verified), then keep it by its address (signing in again replaces its
   * tokens). Refused when someone else in the workspace already has that account.
   * `expected`: who must have started it, and whether it came back through the desktop app.
   */
  async finishSignIn(
    state: string,
    code: string,
    expected?: { userId: string; desktop: boolean },
  ): Promise<{ plugin: Plugin; email: string }> {
    const pending = await this.ctx.store.mailAccounts.finishSignIn(state);
    if (!pending) {
      throw new MailProblem(
        'This sign-in expired. Start it again from Settings → Integrations.',
        'invalid',
      );
    }
    const redirectUri = pending.redirectUri ?? this.redirectUrl;
    if (
      expected &&
      (expected.userId !== pending.userId || expected.desktop !== isDesktopRedirect(redirectUri))
    ) {
      throw new MailProblem('This sign-in wasn’t yours to finish. Start it again.', 'invalid');
    }
    const plugin = await this.ctx.store.plugins.get(pending.workspaceId, pending.pluginId);
    const provider = plugin && mailProvider(plugin);
    if (!plugin || !provider)
      throw new MailProblem('That mail integration was turned off.', 'not_found');
    const endpoints = this.ctx.config.mail[provider];
    const key = this.ctx.config.plugins.secretsKey;
    const verifier = pending.verifier.startsWith('v1:')
      ? (unseal<string>(pending.verifier, key) ?? '')
      : pending.verifier;
    const client = await this.client(plugin);
    try {
      const { tokens, idToken } = await exchangeCode(
        this.ctx.config,
        BUILTIN[provider],
        { clientId: client.clientId, clientSecret: client.clientSecret ?? null },
        { code, verifier, redirectUri },
        this.fetch,
      );
      const who = await identityOf(
        this.ctx.config,
        BUILTIN[provider],
        { clientId: client.clientId, clientSecret: client.clientSecret ?? null },
        tokens,
        idToken,
        this.fetch,
      );
      const profile = await mailApi(provider, {
        token: async () => tokens.access,
        fetch: this.fetch,
        base: endpoints.api,
      }).profile();
      if (!isEmail(profile.email))
        throw new MailProblem(`${plugin.name} didn’t say which account this is.`, 'failing');
      if (who.emailVerified === false) {
        await audit(this.ctx, {
          plugin,
          userId: pending.userId,
          account: profile.email,
          action: 'refused',
          detail: 'The address isn’t verified',
        });
        throw new MailProblem(
          `${plugin.name} says ${profile.email} isn’t verified. Verify it there, then connect again.`,
          'refused',
        );
      }
      if (!tokens.refresh) {
        // Without one the account would stop working within the hour.
        throw new MailProblem(
          `${plugin.name} didn’t allow Workspace to stay signed in. Try again.`,
          'failing',
        );
      }
      const saved = await this.ctx.store.mailAccounts.save({
        pluginId: plugin.id,
        userId: pending.userId,
        email: profile.email,
        name: profile.name,
        secret: seal(
          { access: tokens.access, refresh: tokens.refresh, expiresAt: tokens.expiresAt },
          key,
        ),
        providerAccountId: who.accountId,
        emailVerified: who.emailVerified,
      });
      if (!saved) {
        await audit(this.ctx, {
          plugin,
          userId: pending.userId,
          account: profile.email,
          action: 'refused',
          detail: 'Already connected by someone else',
        });
        throw new MailProblem(
          `${profile.email} is already connected by someone else in this workspace.`,
          'refused',
        );
      }
      await audit(this.ctx, {
        plugin,
        userId: pending.userId,
        account: profile.email.toLowerCase(),
        action: 'connected',
        detail: client.builtin ? 'Signed in with the browser' : 'Signed in (own OAuth app)',
      });
      return { plugin, email: profile.email.toLowerCase() };
    } catch (error) {
      if (error instanceof MailError || error instanceof BuiltinError) {
        throw new MailProblem(error.message, 'failing');
      }
      throw error;
    }
  }

  /**
   * Disconnect & revoke one of a person's accounts: Google is told to forget the sign-in
   * (Microsoft has no way for an app to), then it's forgotten here. What revoking managed.
   */
  async revoke(
    workspaceId: string,
    userId: string,
    accountId: string,
  ): Promise<'revoked' | 'unsupported' | 'failed' | 'none'> {
    const found = await this.ctx.store.mailAccounts.get(workspaceId, userId, accountId);
    if (!found) return 'none';
    const plugin = await this.ctx.store.plugins.get(workspaceId, found.account.pluginId);
    const provider = plugin && mailProvider(plugin);
    if (!plugin || !provider) return 'none';
    if (provider === 'outlook') return 'unsupported';
    let tokens: MailTokens | null;
    try {
      tokens = unseal<MailTokens>(found.secret, this.ctx.config.plugins.secretsKey);
    } catch {
      return 'failed';
    }
    if (!tokens) return 'none';
    const client = await this.client(plugin).catch(() => null);
    if (!client) return 'failed';
    const done = await revokeBuiltin(
      this.ctx.config,
      'google',
      { clientId: client.clientId, clientSecret: client.clientSecret ?? null },
      tokens,
      this.fetch,
    );
    return done ? 'revoked' : 'failed';
  }

  /**
   * One of a person's accounts and its mail API (tokens refreshed as needed). A refused token
   * marks the account as needing a new sign-in; a call that works marks it connected again.
   */
  async open(
    workspaceId: string,
    userId: string,
    accountId: string,
  ): Promise<{ account: MailAccount; api: MailApi }> {
    const found = await this.ctx.store.mailAccounts.get(workspaceId, userId, accountId);
    if (!found) throw new MailProblem('No such mail account.', 'not_found');
    const { account, secret } = found;
    const plugin = await this.ctx.store.plugins.get(workspaceId, account.pluginId);
    const provider = plugin && mailProvider(plugin);
    if (!plugin || !provider) throw new MailProblem('No such mail account.', 'not_found');
    if (!(await mayUse(this.ctx, plugin, userId))) {
      throw new MailProblem(`Only owners and admins use ${plugin.name}.`, 'forbidden');
    }
    const secretsKey = this.ctx.config.plugins.secretsKey;
    let tokens = unseal<MailTokens>(secret, secretsKey);
    if (!tokens)
      throw new MailProblem(
        `Sign in to ${account.email} again in Settings → Integrations.`,
        'needs_auth',
      );
    const endpoints = this.ctx.config.mail[provider];

    const token = async (): Promise<string> => {
      if (tokens!.expiresAt - 60_000 > Date.now()) return tokens!.access;
      if (!tokens!.refresh) throw new MailError('signed out', 401);
      let pendingRefresh = this.refreshing.get(account.id);
      if (!pendingRefresh) {
        pendingRefresh = (async () => {
          const next = await refreshTokens(provider, {
            ...(await this.client(plugin)),
            refreshToken: tokens!.refresh!,
            endpoints,
            fetch: this.fetch,
          });
          await this.ctx.store.mailAccounts.setSecret(account.id, seal(next, secretsKey));
          return next;
        })().finally(() => this.refreshing.delete(account.id));
        this.refreshing.set(account.id, pendingRefresh);
      }
      tokens = await pendingRefresh;
      return tokens.access;
    };

    const raw = mailApi(provider, { token, fetch: this.fetch, base: endpoints.api });
    const store = this.ctx.store.mailAccounts;
    // Each call: problems as MailProblem, and the account's status kept up to date.
    const wrap =
      <A extends unknown[], R>(fn: (...args: A) => Promise<R>) =>
      async (...args: A): Promise<R> => {
        try {
          const result = await fn(...args);
          if (account.status !== 'connected') {
            await store.setStatus(account.id, 'connected', null);
            account.status = 'connected';
          }
          void store.touch(account.id);
          return result;
        } catch (error) {
          if (!(error instanceof MailError)) throw error;
          if (error.status === 401) {
            await store.setStatus(account.id, 'needs_auth', error.message.slice(0, 300));
            throw new MailProblem(
              `Sign in to ${account.email} again in Settings → Integrations.`,
              'needs_auth',
            );
          }
          if (error.status === 400) throw new MailProblem(error.message, 'invalid');
          if (error.status === 404) throw new MailProblem(error.message, 'not_found');
          throw new MailProblem(`${plugin.name}: ${error.message}`, 'failing');
        }
      };
    const api: MailApi = {
      profile: wrap(raw.profile),
      threads: wrap(raw.threads),
      thread: wrap(raw.thread),
      labels: wrap(raw.labels),
      send: wrap(raw.send),
      reply: wrap(raw.reply),
      archive: wrap(raw.archive),
      markRead: wrap(raw.markRead),
    };
    return { account, api };
  }
}
