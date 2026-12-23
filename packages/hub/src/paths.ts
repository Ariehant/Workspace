/**
 * Where the hub keeps its data, and the file that tells the apps how to reach it.
 *
 * - `hub.db`: the update log of each workspace on this computer (node:sqlite).
 * - `files/<workspace>/<id>`: attachments.
 * - `hub.json`: `{port, token, pid, version, sync}`, readable by this user only. An app reads
 *   it to find the running hub; the token guards every request.
 * - `hub.lock`: one hub at a time.
 */
import { homedir } from 'node:os';
import { join } from 'node:path';

/** The port the hub asks for first (another one if it's taken). */
export const HUB_PORT = 47821;

/** The hub's own API (hub.json, /hub/…): a hub with another number is replaced. */
export const HUB_API = 1;

export interface HubFile {
  port: number;
  token: string;
  pid: number;
  /** The app version whose hub this is. */
  version: string;
  /** The hub's API (`HUB_API`) and the sync protocol it speaks. */
  api: number;
  sync: number;
}

/**
 * `WORKSPACE_HUB_DIR`, else `%APPDATA%\workspace-hub`, `~/Library/Application Support/workspace-hub`
 * (macOS) or `~/.local/share/workspace-hub`.
 */
export function defaultHubDir(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  home: string = homedir(),
): string {
  if (env.WORKSPACE_HUB_DIR) return env.WORKSPACE_HUB_DIR;
  if (platform === 'win32') {
    return join(env.APPDATA || join(home, 'AppData', 'Roaming'), 'workspace-hub');
  }
  if (platform === 'darwin') return join(home, 'Library', 'Application Support', 'workspace-hub');
  return join(env.XDG_DATA_HOME || join(home, '.local', 'share'), 'workspace-hub');
}

export const hubFilePath = (dir: string) => join(dir, 'hub.json');
export const lockPath = (dir: string) => join(dir, 'hub.lock');
export const dbPath = (dir: string) => join(dir, 'hub.db');
export const filesDir = (dir: string) => join(dir, 'files');
export const logPath = (dir: string) => join(dir, 'hub.log');
