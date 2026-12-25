import { existsSync } from 'node:fs';
import { resolveRegion, setRegion } from '@workspace/core';
import { PgStore } from '@workspace/storage-remote';
import { buildServer } from './app';
import { ConfigError, loadConfig } from './config';
import { createFileStorage } from './files';
import { resealPlainSecrets } from './plugins/secrets';

/** Is this listen address reachable from this computer only? */
const isLoopback = (host: string) =>
  host === 'localhost' || host === '::1' || /^127\.\d+\.\d+\.\d+$/.test(host);

/** In a container, listening everywhere is only inside it: the compose file decides more. */
const inContainer = () => existsSync('/.dockerenv') || !!process.env.KUBERNETES_SERVICE_HOST;

/** Stop accepting work, finish what's in flight, then close the database. */
const SHUTDOWN_TIMEOUT_MS = 10_000;

async function main(): Promise<void> {
  const config = loadConfig();
  // Published pages and forms: the server's region, not the system's (often "C" in a container).
  setRegion(resolveRegion({ region: config.formatsRegion }, 'en-US'));
  const store = new PgStore(config.databaseUrl);
  const files = createFileStorage(config.files);
  // Long update logs are merged hourly (docs with more than 500 stored updates).
  // Due reminders are looked for every 30 seconds (tests make it shorter).
  const reminderPollMs = Number(process.env.REMINDER_POLL_MS) || undefined;
  const app = buildServer({
    config,
    store,
    files,
    sync: { compactEveryMs: 3_600_000 },
    notify: { reminderPollMs },
  });
  const version = await store.migrate();
  app.log.info({ schema: version }, 'database ready');
  // Credentials older versions kept as given are sealed now (buildServer made sure of a key).
  const resealed = await resealPlainSecrets(store, config.plugins.secretsKey!);
  if (resealed) app.log.info({ count: resealed }, 'sealed stored app credentials');
  await app.listen({ host: config.host, port: config.port });
  // Started by a test (with an IPC channel): say this process is the one listening, so the test
  // can't mistake another server that took the port for this one.
  process.send?.({ listening: config.port });
  if (!isLoopback(config.host) && !inContainer()) {
    app.log.warn(
      { host: config.host },
      'listening on every network this computer is on; set HOST=127.0.0.1 unless a reverse proxy or firewall is in front',
    );
  }
  if (app.ssh) {
    const port = await app.ssh.start();
    app.log.info(
      { port, fingerprint: app.ssh.fingerprint, gateway: config.ssh?.gateway },
      'ssh gateway listening',
    );
  }
  // Index whatever arrived while the server was down (or before search existed).
  void app.indexer.catchUp().catch((error: unknown) => app.log.error({ err: error }, 'indexing'));
  // Notify about what arrived while it was down, and fire reminders that came due.
  void app.notifier.start().catch((error: unknown) => app.log.error({ err: error }, 'notifier'));
  void app.history.start().catch((error: unknown) => app.log.error({ err: error }, 'history'));
  void app.automations
    .start()
    .catch((error: unknown) => app.log.error({ err: error }, 'automations'));
  void app.webhooks.start().catch((error: unknown) => app.log.error({ err: error }, 'webhooks'));
  app.jobs.start();

  let stopping = false;
  const stop = (signal: string) => {
    if (stopping) return;
    stopping = true;
    app.log.info({ signal }, 'shutting down');
    const timer = setTimeout(() => process.exit(1), SHUTDOWN_TIMEOUT_MS);
    timer.unref();
    void app
      .close()
      .then(() => store.close())
      .then(
        () => process.exit(0),
        () => process.exit(1),
      );
  };
  process.on('SIGTERM', () => stop('SIGTERM'));
  process.on('SIGINT', () => stop('SIGINT'));
  // Run by the desktop app (its built-in server): it asks this way, as Windows has no SIGTERM.
  const parentPort = (process as { parentPort?: NodeJS.EventEmitter }).parentPort;
  parentPort?.on('message', (event: { data?: unknown }) => {
    if (event?.data === 'shutdown') stop('shutdown');
  });
  process.on('message', (message) => {
    if (message === 'shutdown') stop('shutdown');
  });
}

main().catch((error: unknown) => {
  if (error instanceof ConfigError) console.error(error.message);
  else console.error(error);
  process.exit(1);
});
