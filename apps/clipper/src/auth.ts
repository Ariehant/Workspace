/**
 * Signing in to a Workspace server: OAuth 2.1 with PKCE, the client registered on the fly
 * (Dynamic Client Registration), the browser's own sign-in window
 * (`chrome.identity.launchWebAuthFlow`), and tokens for `resource=<server>/api/clip`, which work
 * only for clipping. Kept in the extension's local storage; refreshed when they expire.
 */

export interface Session {
  server: string;
  clientId: string;
  accessToken: string;
  refreshToken: string;
  /** Epoch ms. */
  expiresAt: number;
}

const KEY = 'session';

/** The server's origin from what someone typed (https, or http on this computer). */
export function serverOrigin(typed: string): string {
  const text = typed.trim();
  const url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? text : `https://${text}`);
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && local)) {
    throw new Error('Use the server’s https:// address.');
  }
  return url.origin;
}

const base64url = (bytes: Uint8Array) =>
  btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');

export const randomString = (bytes = 32) =>
  base64url(crypto.getRandomValues(new Uint8Array(bytes)));

export async function challengeOf(verifier: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier));
  return base64url(new Uint8Array(digest));
}

export function authorizeUrl(
  server: string,
  p: { clientId: string; redirectUri: string; state: string; challenge: string },
): string {
  const query = new URLSearchParams({
    response_type: 'code',
    client_id: p.clientId,
    redirect_uri: p.redirectUri,
    state: p.state,
    code_challenge: p.challenge,
    code_challenge_method: 'S256',
    scope: 'workspace:read workspace:write',
    resource: `${server}/api/clip`,
  });
  return `${server}/oauth/authorize?${query}`;
}

/** The code from where the sign-in window ended, checked against `state`. */
export function codeFrom(redirected: string, state: string): string {
  const params = new URL(redirected).searchParams;
  const error = params.get('error');
  if (error) {
    throw new Error(
      error === 'access_denied'
        ? 'Sign-in was cancelled.'
        : (params.get('error_description') ?? error),
    );
  }
  if (params.get('state') !== state) throw new Error('Sign-in didn’t match; try again.');
  const code = params.get('code');
  if (!code) throw new Error('The server didn’t send a sign-in code.');
  return code;
}

async function json(response: Response): Promise<Record<string, unknown>> {
  const body = (await response.json().catch(() => ({}))) as Record<string, unknown>;
  if (!response.ok) {
    const message = body.error_description ?? body.message ?? body.error;
    throw new Error(typeof message === 'string' ? message : `The server said ${response.status}.`);
  }
  return body;
}

async function tokens(server: string, form: Record<string, string>) {
  const body = await json(
    await fetch(`${server}/oauth/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ ...form, resource: `${server}/api/clip` }),
    }),
  );
  return {
    accessToken: String(body.access_token),
    refreshToken: String(body.refresh_token),
    expiresAt: Date.now() + Number(body.expires_in ?? 3600) * 1000,
  };
}

export async function signIn(typed: string): Promise<Session> {
  const server = serverOrigin(typed);
  const redirectUri = chrome.identity.getRedirectURL();
  const registered = await json(
    await fetch(`${server}/oauth/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ client_name: 'Workspace Clipper', redirect_uris: [redirectUri] }),
    }),
  );
  const clientId = String(registered.client_id);
  const verifier = randomString();
  const state = randomString(16);
  const redirected = await chrome.identity.launchWebAuthFlow({
    url: authorizeUrl(server, {
      clientId,
      redirectUri,
      state,
      challenge: await challengeOf(verifier),
    }),
    interactive: true,
  });
  const code = codeFrom(redirected, state);
  const session: Session = {
    server,
    clientId,
    ...(await tokens(server, {
      grant_type: 'authorization_code',
      code,
      code_verifier: verifier,
      client_id: clientId,
      redirect_uri: redirectUri,
    })),
  };
  await chrome.storage.local.set({ [KEY]: session });
  return session;
}

export async function currentSession(): Promise<Session | null> {
  const stored = (await chrome.storage.local.get(KEY))[KEY] as Session | undefined;
  if (!stored) return null;
  if (stored.expiresAt - Date.now() > 60_000) return stored;
  try {
    const fresh: Session = {
      ...stored,
      ...(await tokens(stored.server, {
        grant_type: 'refresh_token',
        refresh_token: stored.refreshToken,
        client_id: stored.clientId,
      })),
    };
    await chrome.storage.local.set({ [KEY]: fresh });
    return fresh;
  } catch {
    await chrome.storage.local.remove(KEY);
    return null;
  }
}

export async function signOut(): Promise<void> {
  const stored = (await chrome.storage.local.get(KEY))[KEY] as Session | undefined;
  await chrome.storage.local.remove(KEY);
  if (!stored) return;
  await fetch(`${stored.server}/oauth/revoke`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ token: stored.refreshToken }),
  }).catch(() => {});
}
