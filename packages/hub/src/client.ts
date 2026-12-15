/**
 * For the apps: find the running hub (`hub.json`, then `/hub/info` with its token), or start
 * one and wait for it. Whichever app needs the hub first starts it; the others find it.
 */
import { readFileSync } from 'node:fs';
import { PROTOCOL_VERSION } from '@workspace/sync';
import { HUB_API, hubFilePath, type HubFile } from './paths';

export * from './secure-url';

export interface HubLink {
  port: number;
  token: string;
  /** `http://127.0.0.1:<port>` */
  baseUrl: string;
  version: string;
  pid: number;
}

export interface HubInfo {
  version: string;
  api: number;
  sync: number;
  pid: number;
  connections: number;
  workspaces: { id: string; name: string; latest: number }[];
}

const readHubFile = (dir: string): HubFile | null => {
  try {
    return JSON.parse(readFileSync(hubFilePath(dir), 'utf8')) as HubFile;
  } catch {
    return null;
  }
};

/** A request to the hub (JSON in and out); throws on a failed request. */
export async function hubRequest<T>(
  link: HubLink,
  method: string,
  path: string,
  body?: unknown,
  timeoutMs = 5_000,
): Promise<T> {
  const response = await fetch(`${link.baseUrl}${path}`, {
    method,
    headers: {
      authorization: `Bearer ${link.token}`,
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!response.ok) throw new Error(`Hub answered ${response.status} to ${method} ${path}`);
  return (await response.json()) as T;
}

type Found = { link: HubLink; info: HubInfo } | null;

/** The running hub, if `hub.json` names one that answers. */
export async function findHub(dir: string): Promise<Found> {
  const file = readHubFile(dir);
  if (!file) return null;
  const link: HubLink = {
    port: file.port,
    token: file.token,
    baseUrl: `http://127.0.0.1:${file.port}`,
    version: file.version,
    pid: file.pid,
  };
  try {
    return { link, info: await hubRequest<HubInfo>(link, 'GET', '/hub/info', undefined, 1_500) };
  } catch {
    return null;
  }
}

export interface EnsureOptions {
  dir: string;
  /** Start a hub process (detached); it writes `hub.json` once it listens. */
  spawn: () => void;
  timeoutMs?: number;
}

/** A hub this app can use: a hub on another API or sync protocol is asked to leave. */
export const compatible = (info: HubInfo) => info.api === HUB_API && info.sync === PROTOCOL_VERSION;

/**
 * The running hub, or a new one. A hub this app can't talk to (an older or newer app's) is
 * asked to shut down first.
 */
export async function ensureHub({
  dir,
  spawn,
  timeoutMs = 15_000,
}: EnsureOptions): Promise<HubLink> {
  let found = await findHub(dir);
  if (found && compatible(found.info)) return found.link;
  if (found) {
    await hubRequest(found.link, 'POST', '/hub/shutdown').catch(() => {});
    const start = Date.now();
    while (Date.now() - start < 5_000 && (await findHub(dir))?.link.pid === found.link.pid) {
      await new Promise((r) => setTimeout(r, 100));
    }
  }
  spawn();
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    await new Promise((r) => setTimeout(r, 100));
    found = await findHub(dir);
    if (found && compatible(found.info)) return found.link;
  }
  throw new Error('The local hub did not start');
}
