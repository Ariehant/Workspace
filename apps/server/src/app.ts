import { unsplashRoutes } from './unsplash-routes';
import { exportRoutes } from './export-routes';
import { moveRoutes } from './move-routes';
import { rulesRoutes } from './rules-routes';
import { duplicateRoutes } from './publish/duplicate';
import { VERSION } from './version';
import cookie from '@fastify/cookie';
import rateLimit from '@fastify/rate-limit';
import type { PgStore } from '@workspace/storage-remote';
import Fastify, { type FastifyInstance } from 'fastify';
import { AccessService } from './access/service';
import { adminRoutes } from './admin-routes';
import { appClientRoutes, SyncTickets } from './auth/app-clients';
import { csrfGuard } from './auth/context';
import { DocEditor } from './docs-edit';
import { OidcClients } from './auth/oidc';
import { authRoutes } from './auth/routes';
import type { Config } from './config';
import type { ServerContext } from './context';
import type { FileStorage } from './files';
import { smtpMailer, type Mailer } from './mailer';
import { inviteRoutes, memberRoutes } from './members/routes';
import { scopeRoutes } from './scopes/routes';
import { Sharing } from './scopes/sharing';
import { MembersDoc } from './members/members-doc';
import { HistoryKeeper, type HistoryOptions } from './history/keeper';
import { Notifier } from './notify/notifier';
import { pageRoutes } from './publish/routes';
import { Site, siteRoutes } from './publish/site';
import { notificationRoutes } from './notify/routes';
import { accessRequestRoutes } from './access-requests/routes';
import { shareLinkRoutes } from './share-links/routes';
import { Indexer } from './search/indexer';
import { JobRunner, type JobRunnerOptions } from './jobs/runner';
import { Automations, type AutomationOptions } from './automations/runner';
import { WebhookEvents, type WebhookEventsOptions } from './webhooks/integration-events';
import { EmailDigests, type DigestOptions } from './notify/digests';
import { emailRoutes } from './notify/email-routes';
import { syncEndpoint, type SyncOptions } from './sync/endpoint';
import { fileRoutes } from './files-routes';
import { formRoutes } from './forms/routes';
import { automationRoutes } from './automations/routes';
import { buttonRoutes } from './buttons/routes';
import { agentRoutes, type AgentOptions } from './agents/routes';
import { clipRoutes } from './clip/routes';
import { apiRoutes, type ApiOptions } from './api/plugin';
import { integrationRoutes } from './integrations/routes';
import { PluginClients } from './plugins/client';
import { pluginRoutes } from './plugins/routes';
import { ensureSecretsKey } from './plugins/secrets';
import { MailService } from './mail/service';
import { mailRoutes } from './mail/routes';
import { connectedRoutes } from './connected/routes';
import { settingsRoutes } from './settings-routes';
import { SshGateway } from './ssh/gateway';
import { GoGateway, type Gateway } from './ssh/sshgate';
import { sshRoutes } from './ssh/routes';
import { e2eRoutes } from './e2e/routes';
import { webApp } from './web';
import { workspaceRoutes } from './workspaces';

export { VERSION };

declare module 'fastify' {
  interface FastifyInstance {
    /** The search indexer (main.ts starts its catch-up after listening). */
    indexer: Indexer;
    /** Notifications (main.ts starts it after listening). */
    notifier: Notifier;
    /** Page history (main.ts starts it after listening). */
    history: HistoryKeeper;
    /** The job queue's runner (main.ts starts it after listening). */
    jobs: JobRunner;
    /** Edits the server makes to docs for someone (forms, automations, the API). */
    docs: DocEditor;
    /** Database automations (main.ts starts their catch-up after listening). */
    automations: Automations;
    /** Integrations' webhook events (main.ts starts their catch-up after listening). */
    webhooks: WebhookEvents;
    /** The SSH gateway, when SSH_PORT is set (main.ts starts it after listening). */
    ssh: Gateway | null;
  }
}

export interface ServerDeps {
  config: Config;
  store: PgStore;
  files: FileStorage;
  /** Single sign-on clients (made from the config when not given). */
  oidc?: OidcClients;
  sync?: SyncOptions;
  /** Search index: wait this long after changes before indexing. */
  indexDelayMs?: number;
  /** Notifications: wait this long after changes; look for due reminders this often. */
  notify?: { delayMs?: number; reminderPollMs?: number; now?: () => number };
  /** Page history: how long a doc must be quiet before a snapshot, and how often to look. */
  history?: HistoryOptions;
  /** Automations: how long after changes to look at them (tests shorten it). */
  automations?: AutomationOptions;
  /** Email digests: how long a mention waits unread (tests shorten it). */
  digests?: DigestOptions;
  /** Integration webhooks: delays and merging (tests shorten them). */
  webhookEvents?: WebhookEventsOptions;
  /** The public API's rate limit per integration (tests lower or raise it). */
  api?: ApiOptions;
  /** AI agents over MCP (tests fetch client metadata their own way). */
  agents?: AgentOptions;
  /** Sends invite emails (default: SMTP from the config, or none). */
  mailer?: Mailer | null;
  /** The job queue: how often to look for due jobs, and retry waits (tests shorten them). */
  jobs?: JobRunnerOptions;
}

/** The HTTP server and its routes (listening is up to the caller). */
export function buildServer({
  config,
  store,
  files,
  oidc,
  sync,
  indexDelayMs,
  notify,
  history: historyOptions,
  mailer,
  jobs: jobOptions,
  automations: automationOptions,
  webhookEvents: webhookOptions,
  digests: digestOptions,
  api: apiOptions,
  agents: agentOptions,
}: ServerDeps): FastifyInstance {
  // Connected apps' secrets are always sealed: a key from SECRETS_KEY, or one made once.
  ensureSecretsKey(config);
  const trusted = config.trustProxy;
  const trustProxy =
    typeof trusted === 'number' ? (_address: string, hop: number) => hop < trusted : trusted;
  const app = Fastify({
    logger:
      config.logLevel === 'silent'
        ? false
        : {
            level: config.logLevel,
            // Never log credentials.
            redact: [
              'req.headers.authorization',
              'req.headers.cookie',
              'res.headers["set-cookie"]',
            ],
          },
    bodyLimit: 1024 * 1024,
    // Only the configured proxies' X-Forwarded-* headers count (request.ip, protocol).
    trustProxy,
  });
  const indexer = new Indexer(store, {
    delayMs: indexDelayMs,
    onError: (error, workspaceId) => app.log.error({ err: error, workspaceId }, 'indexing failed'),
  });
  // The sync endpoint is set up last (it needs the routes' hooks in place); routes reach
  // it through `realtime`, which only runs once requests are served.
  let endpoint: ReturnType<typeof syncEndpoint> | null = null;
  const live = () => {
    if (!endpoint) throw new Error('The sync endpoint is not running yet');
    return endpoint;
  };
  const realtime: ServerContext['realtime'] = {
    appendFromServer: (workspaceId, updates, userId) =>
      live().hub.appendFromServer(workspaceId, updates, userId),
    disconnect: (workspaceId, userId, removed) => live().disconnect(workspaceId, userId, removed),
    signal: (workspaceId, userId, payload) => endpoint?.hub.deliver(workspaceId, userId, payload),
    logChanged: (workspaceId) => endpoint?.hub.notify(workspaceId),
  };
  const access = new AccessService(store, {
    onError: (error, workspaceId) =>
      app.log.error({ err: error, workspaceId }, 'row and field rules failed'),
  });
  // Made once the context exists (it lines up emails for notifications).
  let digests: EmailDigests | null = null;
  const notifier = new Notifier(store, access, {
    ...notify,
    onStored: (n) =>
      void digests
        ?.noticed(n)
        .catch((error: unknown) => app.log.error({ err: error }, 'email digest failed')),
    deliver: (workspaceId, userId, notification) =>
      endpoint?.hub.deliver(workspaceId, userId, JSON.stringify(notification)),
    onError: (error, workspaceId) =>
      app.log.error({ err: error, workspaceId }, 'notifications failed'),
  });
  const history = new HistoryKeeper(store, {
    ...historyOptions,
    onError: (error) => app.log.error({ err: error }, 'page history failed'),
  });
  const jobs = new JobRunner(store, {
    ...jobOptions,
    onError: (error, job) =>
      app.log.error({ err: error, job: job?.id, kind: job?.kind }, 'job failed'),
  });
  /** The SSH gateway: sshgate (Go) or the one in this process, as config says. */
  const makeGateway = (ssh: NonNullable<Config['ssh']>): Gateway => {
    const options = {
      port: ssh.port,
      host: ssh.host,
      hostKeyFile: ssh.hostKeyFile,
      // Forwards go to this server's own port, on this machine (where it listens).
      upstream: () => {
        const address = app.server.address();
        const bound = typeof address === 'object' && address ? address : null;
        const listening = bound?.address ?? config.host;
        const host = listening === '0.0.0.0' || listening === '::' ? '127.0.0.1' : listening;
        return { host, port: bound?.port ?? config.port };
      },
      store,
      log: (message: string, details?: Record<string, unknown>) =>
        app.log.info(details ?? {}, message),
      relay: ssh.relay,
    };
    return ssh.gateway === 'go'
      ? new GoGateway({ ...options, bin: ssh.sshgateBin })
      : new SshGateway(options);
  };
  const ctx: ServerContext = {
    config,
    store,
    files,
    oidc: oidc ?? new OidcClients(config),
    indexer,
    notifier,
    history,
    jobs,
    access,
    realtime,
    docs: new DocEditor(store, access, realtime),
    members: new MembersDoc({ store, append: realtime.appendFromServer }),
    mailer: mailer === undefined ? smtpMailer(config) : mailer,
    ssh: config.ssh ? makeGateway(config.ssh) : null,
    // Made just below: they need the context.
    sharing: null as unknown as Sharing,
    automations: null as unknown as Automations,
    webhooks: null as unknown as WebhookEvents,
    plugins: null as unknown as PluginClients,
    mail: null as unknown as MailService,
  };
  ctx.plugins = new PluginClients(ctx);
  ctx.mail = new MailService(ctx);
  ctx.sharing = new Sharing(ctx);
  ctx.automations = new Automations(ctx, {
    ...automationOptions,
    onError: (error, workspaceId) =>
      app.log.error({ err: error, workspaceId }, 'automations failed'),
  });
  ctx.webhooks = new WebhookEvents(ctx, {
    ...webhookOptions,
    onError: (error, workspaceId) =>
      app.log.error({ err: error, workspaceId }, 'webhook events failed'),
  });
  digests = new EmailDigests(ctx, digestOptions);
  app.decorate('indexer', indexer);
  app.decorate('notifier', notifier);
  app.decorate('history', history);
  app.decorate('jobs', jobs);
  app.decorate('docs', ctx.docs);
  app.decorate('automations', ctx.automations);
  app.decorate('webhooks', ctx.webhooks);
  app.decorate('ssh', ctx.ssh);
  app.addHook('onClose', () =>
    Promise.all([
      indexer.close(),
      notifier.close(),
      history.close(),
      ctx.automations.close(),
      ctx.webhooks.close(),
      jobs.close(),
      ctx.ssh?.close(),
    ]),
  );
  const site = new Site(ctx);

  app.decorateRequest('auth', null);
  void app.register(cookie);
  // Limits are set per route (the sign-in endpoints), keyed by client IP.
  void app.register(rateLimit, {
    global: false,
    errorResponseBuilder: (_request, context) => ({
      statusCode: context.statusCode,
      error: 'rate_limited',
      message: `Too many requests. Try again in ${context.after}.`,
    }),
  });
  app.addHook('onRequest', csrfGuard);
  // The phone apps: CORS for their pages, sync tickets and media tokens.
  const syncTickets = new SyncTickets();
  appClientRoutes(app, ctx, syncTickets);
  // Errors as `{ error, message }`, like the routes' own.
  app.setErrorHandler(
    (
      error: { statusCode?: number; validation?: unknown; message: string; error?: string },
      request,
      reply,
    ) => {
      const status = error.statusCode ?? 500;
      if (status >= 500) request.log.error(error);
      void reply.code(status).send({
        error: error.validation
          ? 'invalid'
          : status === 429
            ? 'rate_limited'
            : status >= 500
              ? 'internal'
              : (error.error ?? 'error'),
        message: status >= 500 ? 'Something went wrong on the server.' : error.message,
      });
    },
  );

  // Liveness: the process is up.
  app.get('/api/health', async () => ({ ok: true, version: VERSION }));

  // Readiness: the database and file storage answer. Anyone can ask, so a failure says only
  // which part failed; why (an address, a path, a driver's message) goes to the log.
  app.get('/api/ready', async (request, reply) => {
    const checks: Record<string, 'ok' | 'failed'> = {};
    const check = async (name: string, run: () => Promise<unknown>) => {
      try {
        await run();
        checks[name] = 'ok';
      } catch (error) {
        checks[name] = 'failed';
        request.log.error({ err: error, check: name }, 'readiness check failed');
      }
    };
    await check('database', () => store.pool.query('SELECT 1'));
    await check('files', () => files.check());
    const ok = Object.values(checks).every((v) => v === 'ok');
    return reply.code(ok ? 200 : 503).send({ ok, checks });
  });

  void app.register(async (scope) => {
    authRoutes(scope, ctx);
    workspaceRoutes(scope, ctx);
    adminRoutes(scope, ctx);
    fileRoutes(scope, ctx);
    settingsRoutes(scope, ctx);
    sshRoutes(scope, ctx);
    e2eRoutes(scope, ctx);
    memberRoutes(scope, ctx);
    inviteRoutes(scope, ctx);
    scopeRoutes(scope, ctx);
    notificationRoutes(scope, ctx);
    accessRequestRoutes(scope, ctx);
    shareLinkRoutes(scope, ctx);
    pageRoutes(scope, ctx, site, history);
    siteRoutes(scope, ctx, site);
    formRoutes(scope, ctx);
    automationRoutes(scope, ctx);
    buttonRoutes(scope, ctx);
    integrationRoutes(scope, ctx);
    pluginRoutes(scope, ctx);
    mailRoutes(scope, ctx);
    connectedRoutes(scope, ctx);
    emailRoutes(scope, ctx);
    exportRoutes(scope, ctx);
    moveRoutes(scope, ctx);
    rulesRoutes(scope, ctx);
    duplicateRoutes(scope, ctx);
    unsplashRoutes(scope, ctx);
  });
  apiRoutes(app, ctx, apiOptions);
  // AI agents over MCP, with OAuth sign-in (form bodies are parsed in this scope only).
  void app.register(async (scope) => agentRoutes(scope, ctx, agentOptions));
  void app.register(async (scope) => clipRoutes(scope, ctx));
  webApp(app, config.webDir);
  endpoint = syncEndpoint(app, ctx, { tickets: syncTickets, ...sync });

  return app;
}
