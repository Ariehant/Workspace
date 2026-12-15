/**
 * Whether a URL is safe to send a password, token, session or OAuth code to: HTTPS (or WSS),
 * or plain HTTP to this computer only (127.0.0.0/8, ::1, localhost). Both apps and the hub ask
 * before every request that carries one, and `fetchWithCredentials` never follows a redirect
 * to another origin (or from https to http) with it.
 */

/** Shown when a server's address is plain HTTP to another computer. */
export const INSECURE_SERVER_MESSAGE =
  "This server isn't using HTTPS, so signing in would send your password unprotected. Use its https:// address.";

/** A request that would have sent credentials somewhere unsafe; nothing was sent. */
export class InsecureUrlError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InsecureUrlError';
  }
}

/** A hostname as `URL` gives it (lowercase, IPv4 in dotted quads, IPv6 in brackets). */
export function isLoopbackHost(hostname: string): boolean {
  const host = hostname.toLowerCase();
  if (host === 'localhost' || host === 'localhost.') return true;
  if (/^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host)) return true;
  if (host === '[::1]') return true;
  // IPv4-mapped 127.0.0.0/8 (`URL` writes `[::ffff:127.0.0.1]` as `[::ffff:7f00:1]`).
  return /^\[::ffff:7f[0-9a-f]{2}:[0-9a-f]{1,4}\]$/.test(host);
}

/** Why credentials can't be sent to `input`, or null if they can. */
export function credentialUrlProblem(input: string | URL): string | null {
  let url: URL;
  try {
    url = new URL(input);
  } catch {
    return "That isn't a valid address.";
  }
  if (url.username || url.password) return 'Leave the name and password out of the address.';
  if (url.protocol === 'https:' || url.protocol === 'wss:') return null;
  if (url.protocol !== 'http:' && url.protocol !== 'ws:')
    return "Use the server's https:// address.";
  return isLoopbackHost(url.hostname) ? null : INSECURE_SERVER_MESSAGE;
}

/** Throws an `InsecureUrlError` unless credentials can be sent to `input`. */
export function assertCredentialUrl(input: string | URL): void {
  const problem = credentialUrlProblem(input);
  if (problem) throw new InsecureUrlError(problem);
}

const MAX_REDIRECTS = 5;
const BODY_HEADERS = ['content-encoding', 'content-language', 'content-location', 'content-type'];

const urlOf = (input: string | URL | Request) =>
  typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;

/**
 * `fetch` for a request that carries credentials. The URL is checked first; a redirect is
 * followed only within the same origin (so never from https to http), and one elsewhere is
 * refused before anything is sent there. A caller's own `redirect: 'manual'` or `'error'` is
 * kept as is.
 */
export async function fetchWithCredentials(
  fetchImpl: typeof fetch,
  input: string | URL | Request,
  init: RequestInit = {},
): Promise<Response> {
  let url = urlOf(input);
  assertCredentialUrl(url);
  if (init.redirect === 'manual' || init.redirect === 'error') return fetchImpl(input, init);
  let request: RequestInit = { ...init, redirect: 'manual' };
  let target: string | URL | Request = input;
  for (let hops = 0; ; hops++) {
    const response = await fetchImpl(target, request);
    const location = response.headers.get('location');
    if (response.status < 300 || response.status > 399 || response.status === 304 || !location) {
      return response;
    }
    await response.body?.cancel().catch(() => {});
    const next = new URL(location, url);
    if (next.origin !== new URL(url).origin) {
      throw new InsecureUrlError(
        `The server sent the request on to ${next.origin}, so it was stopped there rather than send your sign-in along.`,
      );
    }
    if (hops >= MAX_REDIRECTS) throw new InsecureUrlError('The server redirected too many times.');
    const method = (request.method ?? 'GET').toUpperCase();
    if (
      (response.status === 303 && method !== 'GET' && method !== 'HEAD') ||
      ((response.status === 301 || response.status === 302) && method === 'POST')
    ) {
      // As fetch does: the next hop is a GET, without the body.
      const headers = new Headers(request.headers);
      for (const name of BODY_HEADERS) headers.delete(name);
      request = { ...request, method: 'GET', body: undefined, headers };
    } else if (
      request.body != null &&
      typeof request.body !== 'string' &&
      !(request.body instanceof URLSearchParams)
    ) {
      throw new InsecureUrlError('The server redirected an upload; it was not sent again.');
    }
    url = next.href;
    target = url;
  }
}
