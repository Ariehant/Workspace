import { homedir } from 'node:os';
import { join } from 'node:path';

export const DATA_DIR_NAME = 'workspace-app';

/**
 * Where the workspace database and files live.
 *
 * - Linux: the XDG base directory spec, `$XDG_DATA_HOME/workspace-app`, which is
 *   `~/.local/share/workspace-app` by default.
 * - Windows: `%APPDATA%\workspace-app` (the roaming profile, where Windows apps keep their data).
 * - macOS: `~/Library/Application Support/workspace-app`, where Mac apps keep theirs.
 *
 * `WORKSPACE_DATA_DIR` overrides it (used by tests, and handy for keeping several separate
 * workspaces).
 */
export function resolveDataDir(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string {
  if (env.WORKSPACE_DATA_DIR) return env.WORKSPACE_DATA_DIR;
  if (platform === 'win32') {
    return join(env.APPDATA || join(homedir(), 'AppData', 'Roaming'), DATA_DIR_NAME);
  }
  if (platform === 'darwin') {
    return join(homedir(), 'Library', 'Application Support', DATA_DIR_NAME);
  }
  const dataHome = env.XDG_DATA_HOME || join(homedir(), '.local', 'share');
  return join(dataHome, DATA_DIR_NAME);
}

/**
 * macOS gives an app opened from the Finder or the Dock a bare PATH (/usr/bin:/bin:/usr/sbin:/sbin),
 * without Homebrew's or Docker Desktop's commands: add those folders (where a Terminal would
 * find docker, its credential helper and Homebrew's ssh), after whatever is already there.
 */
export function macPath(path: string | undefined): string {
  const parts = (path ?? '').split(':').filter(Boolean);
  for (const dir of [
    '/usr/local/bin',
    '/opt/homebrew/bin',
    '/Applications/Docker.app/Contents/Resources/bin',
  ]) {
    if (!parts.includes(dir)) parts.push(dir);
  }
  return parts.join(':');
}
