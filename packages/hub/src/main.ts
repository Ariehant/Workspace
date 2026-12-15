/**
 * The hub process (run by an app: its own binary with ELECTRON_RUN_AS_NODE=1, this file, and
 * WORKSPACE_HUB_DIR / WORKSPACE_HUB_VERSION in the environment). Exits once idle.
 */
import { appendFileSync, mkdirSync, statSync, truncateSync } from 'node:fs';
import { HubRunningError, startHub } from './server';
import { defaultHubDir, logPath } from './paths';

const dir = defaultHubDir();
mkdirSync(dir, { recursive: true, mode: 0o700 });
const logFile = logPath(dir);
try {
  if (statSync(logFile).size > 1024 * 1024) truncateSync(logFile, 0);
} catch {
  // No log yet.
}
const log = (line: string) => {
  try {
    appendFileSync(logFile, `${new Date().toISOString()} [${process.pid}] ${line}\n`);
  } catch {
    // Logging is best effort.
  }
};

const number = (value: string | undefined) => (value ? Number(value) : undefined);

startHub({
  dir,
  version: process.env.WORKSPACE_HUB_VERSION ?? '0.0.0',
  port: number(process.env.WORKSPACE_HUB_PORT),
  idleMs: number(process.env.WORKSPACE_HUB_IDLE_MS),
  log,
  onClosed: () => process.exit(0),
}).then(
  (hub) => {
    for (const signal of ['SIGTERM', 'SIGINT'] as const) {
      process.on(signal, () => void hub.close());
    }
  },
  (error: unknown) => {
    // Another app started one a moment earlier: that one serves.
    if (error instanceof HubRunningError) process.exit(0);
    log(
      `failed to start: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`,
    );
    process.exit(1);
  },
);
