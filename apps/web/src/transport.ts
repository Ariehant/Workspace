/**
 * How the web UI reaches its server.
 *
 * - **In a browser** (the server's own page): same origin, the session cookie, and the
 *   `x-workspace-client` header the server asks of changes.
 * - **In the phone apps** (`vite build --mode app`, loaded from the app's own files): the
 *   server the person connected to, a bearer token, a one-time ticket for the sync socket
 *   (a WebView's socket can't send headers), and a media token for images and files.
 */

export interface AppSession {
  /** The server's address, e.g. https://notes.example.com (no trailing slash). */
  server: string;
  token: string;
}

/**
 * Where the phone app keeps its server and sign-in. The browser's storage here; the apps
 * swap in the system keychain (`setSessionStore`) before anything is read.
 */
export interface SessionStore {
  load(): Promise<AppSession | null>;
  save(session: AppSession | null): Promise<void>;
}

const STORAGE_KEY = 'workspace.app-session';

export const localSessionStore: SessionStore = {
  async load() {
    try {
      const value = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? 'null') as AppSession | null;
      return value?.server && value.token ? value : null;
    } catch {
      return null;
    }
  },
  async save(session) {
    if (session) localStorage.setItem(STORAGE_KEY, JSON.stringify(session));
    else localStorage.removeItem(STORAGE_KEY);
  },
};

/** True in the phone apps' build. */
export const isAppBuild = (): boolean => import.meta.env.MODE === 'app';

let store: SessionStore = localSessionStore;
let session: AppSession | null = null;
/** The server picked on the connect screen, before signing in. */
let pendingServer: string | null = null;
let media: { token: string; renewAt: number } | null = null;

export function setSessionStore(next: SessionStore) {
  store = next;
}

/** Load the saved session (the phone apps; a no-op in a browser). */
export async function loadSession(): Promise<AppSession | null> {
  if (!isAppBuild()) return null;
  session = await store.load();
  return session;
}

export const currentSession = () => session;

/** The server to talk to before signing in (the connect screen sets it). */
export function chooseServer(server: string) {
  pendingServer = normalizeServer(server);
}

export async function saveSession(next: AppSession | null) {
  session = next;
  media = null;
  await store.save(next);
}

/** `notes.example.com` → `https://notes.example.com`; keeps http:// when it's given. */
export function normalizeServer(input: string): string {
  let value = input.trim();
  if (!/^https?:\/\//i.test(value)) value = `https://${value}`;
  const url = new URL(value);
  return url.origin;
}

/** The address prefix for API paths ('' in a browser: same origin). */
export function apiBase(): string {
  if (!isAppBuild()) return '';
  return session?.server ?? pendingServer ?? '';
}

/** The headers every API request carries. */
export function apiHeaders(): Record<string, string> {
  if (!isAppBuild()) return { 'x-workspace-client': 'web' };
  return {
    'x-workspace-client': 'mobile',
    ...(session ? { authorization: `Bearer ${session.token}` } : {}),
  };
}

/** Cookies go with same-origin requests in a browser; never from the apps. */
export const apiCredentials = (): RequestCredentials => (isAppBuild() ? 'omit' : 'same-origin');

/** `fetch` against the server, with the right address, headers and credentials. */
export function serverFetch(path: string, init: RequestInit = {}): Promise<Response> {
  return fetch(`${apiBase()}${path}`, {
    ...init,
    credentials: apiCredentials(),
    headers: { ...apiHeaders(), ...(init.headers as Record<string, string> | undefined) },
  });
}

/** The sync socket's address: same origin with the cookie, or the server with a ticket. */
export async function syncSocketUrl(workspaceId: string): Promise<string> {
  if (!isAppBuild()) {
    const protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
    return `${protocol}//${location.host}/api/sync/${workspaceId}`;
  }
  const response = await serverFetch('/api/sync/ticket', { method: 'POST' });
  if (!response.ok) throw new Error(`No sync ticket (${response.status})`);
  const { ticket } = (await response.json()) as { ticket: string };
  const url = new URL(`/api/sync/${workspaceId}`, apiBase());
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  url.searchParams.set('ticket', ticket);
  return url.toString();
}

/** Ask for a media token now and then; the apps' file addresses carry it. */
export async function refreshMediaToken(now = Date.now()): Promise<void> {
  if (!isAppBuild() || !session) return;
  if (media && media.renewAt > now) return;
  const response = await serverFetch('/api/auth/media-token', { method: 'POST' });
  if (!response.ok) return;
  const { token, expiresAt } = (await response.json()) as { token: string; expiresAt: string };
  // Renew halfway through, so an open page's images keep working.
  media = { token, renewAt: now + (Date.parse(expiresAt) - now) / 2 };
}

/** A file's address an `<img>` or a link can use. */
export function fileAddress(path: string): string {
  if (!isAppBuild()) return path;
  const url = `${apiBase()}${path}`;
  return media
    ? `${url}${url.includes('?') ? '&' : '?'}media=${encodeURIComponent(media.token)}`
    : url;
}
