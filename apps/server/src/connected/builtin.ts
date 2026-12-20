/**
 * Signing in to apps with no setup: the maintainers' own OAuth clients for Google, Microsoft
 * and GitHub (installed-app clients, built into the server image from the release's secrets,
 * or set with `BUILTIN_OAUTH_<PROVIDER>_CLIENT_ID`/`_SECRET`), so people sign in with their
 * browser instead of an admin pasting a client ID and secret.
 *
 * Installed-app clients come back to a loopback address on any port
 * (`http://127.0.0.1:<port>/callback`): the desktop app listens there for the one sign-in it
 * started, then hands the code to the server; the web app does when its server is itself on
 * this computer (`PUBLIC_URL` on 127.0.0.1 or localhost). Every sign-in has a fresh `state`
 * and a PKCE (S256) challenge, and the server reads who the account is from the provider
 * before keeping anything.
 */
import type { BuiltinProvider } from '@workspace/core';
import { createHash, randomBytes } from 'node:crypto';
import type { Config } from '../config';

export interface BuiltinClient {
  clientId: string;
  /** Installed-app clients' "secret" (Google, GitHub ask for one; it isn't kept secret). */
  clientSecret: string | null;
}

export interface BuiltinTokens {
  access: string;
  refresh: string | null;
  /** Epoch milliseconds; far ahead for tokens that don't expire (GitHub's). */
  expiresAt: number;
  scope: string | null;
}

/** Who signed in, as the provider says. */
export interface BuiltinIdentity {
  accountId: string;
  email: string | null;
  emailVerified: boolean | null;
  name: string | null;
}

export class BuiltinError extends Error {
  constructor(
    message: string,
    readonly code: 'unavailable' | 'needs_loopback' | 'refused' | 'unverified' | 'failing',
  ) {
    super(message);
    this.name = 'BuiltinError';
  }
}

const NEVER = 8_640_000_000_000_000;

/** Extra parameters each provider's sign-in page wants. */
const PARAMS: Record<BuiltinProvider, Record<string, string>> = {
  // A refresh token every time, and the account picker (a second account can be added).
  google: {
    access_type: 'offline',
    prompt: 'consent select_account',
    include_granted_scopes: 'true',
  },
  microsoft: { prompt: 'select_account' },
  github: { allow_signup: 'false' },
};

export const PROVIDER_NAMES: Record<BuiltinProvider, string> = {
  google: 'Google',
  microsoft: 'Microsoft',
  github: 'GitHub',
};

/** The server's built-in client for a provider, if it has one. */
export function builtinClient(config: Config, provider: BuiltinProvider): BuiltinClient | null {
  return config.builtinOauth.clients[provider] ?? null;
}

const LOOPBACK = new Set(['127.0.0.1', 'localhost', '[::1]']);

/** Is the server itself on this computer (so a browser here can come back to it)? */
export function serverIsLoopback(config: Config): boolean {
  try {
    return LOOPBACK.has(new URL(config.publicUrl).hostname);
  } catch {
    return false;
  }
}

/**
 * Where a built-in sign-in comes back to: the desktop app's one-off loopback listener (its
 * port), else this server's own callback when it is on loopback. Null: neither (a server
 * elsewhere, reached from a browser), so a built-in client can't be used.
 */
export function loopbackRedirect(
  config: Config,
  callbackPath: string,
  desktopPort: number | null | undefined,
): string | null {
  if (desktopPort) return `http://127.0.0.1:${desktopPort}/callback`;
  return serverIsLoopback(config) ? `${config.publicUrl}${callbackPath}` : null;
}

/** Is this a loopback redirect a desktop listener made (not some other address)? */
export const isDesktopRedirect = (uri: string) =>
  /^http:\/\/127\.0\.0\.1:\d{1,5}\/callback$/.test(uri);

const base64url = (bytes: Buffer) => bytes.toString('base64url');

/** A PKCE verifier and its S256 challenge. */
export function pkcePair(): { verifier: string; challenge: string } {
  const verifier = base64url(randomBytes(32));
  return { verifier, challenge: base64url(createHash('sha256').update(verifier).digest()) };
}

export const newState = () => base64url(randomBytes(32));

export function authorizationUrl(
  config: Config,
  provider: BuiltinProvider,
  o: {
    clientId: string;
    redirectUri: string;
    state: string;
    challenge: string;
    scopes: readonly string[];
  },
): string {
  const url = new URL(config.builtinOauth.endpoints[provider].authorize);
  url.search = new URLSearchParams({
    client_id: o.clientId,
    redirect_uri: o.redirectUri,
    response_type: 'code',
    scope: o.scopes.join(' '),
    state: o.state,
    code_challenge: o.challenge,
    code_challenge_method: 'S256',
    ...PARAMS[provider],
  }).toString();
  return url.toString();
}

interface TokenAnswer {
  access_token?: string;
  refresh_token?: string;
  expires_in?: number;
  scope?: string;
  id_token?: string;
  error?: string;
  error_description?: string;
}

async function tokenRequest(
  config: Config,
  provider: BuiltinProvider,
  client: BuiltinClient,
  form: Record<string, string>,
  fetchFn: typeof fetch,
): Promise<{ tokens: BuiltinTokens; idToken: string | null }> {
  const body = new URLSearchParams({ client_id: client.clientId, ...form });
  if (client.clientSecret) body.set('client_secret', client.clientSecret);
  const res = await fetchFn(config.builtinOauth.endpoints[provider].token, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
    body,
    signal: AbortSignal.timeout(30_000),
  });
  const json = (await res.json().catch(() => ({}))) as TokenAnswer;
  if (!res.ok || !json.access_token) {
    throw new BuiltinError(
      `${PROVIDER_NAMES[provider]} refused the sign-in: ${json.error_description || json.error || res.status}`,
      'refused',
    );
  }
  return {
    tokens: {
      access: json.access_token,
      refresh: json.refresh_token ?? null,
      expiresAt: json.expires_in ? Date.now() + json.expires_in * 1000 : NEVER,
      scope: json.scope ?? null,
    },
    idToken: json.id_token ?? null,
  };
}

export const exchangeCode = (
  config: Config,
  provider: BuiltinProvider,
  client: BuiltinClient,
  o: { code: string; verifier: string; redirectUri: string },
  fetchFn: typeof fetch,
) =>
  tokenRequest(
    config,
    provider,
    client,
    {
      grant_type: 'authorization_code',
      code: o.code,
      code_verifier: o.verifier,
      redirect_uri: o.redirectUri,
    },
    fetchFn,
  );

/** New tokens; the refresh token stays when the provider doesn't send a new one. */
export async function refreshBuiltin(
  config: Config,
  provider: BuiltinProvider,
  client: BuiltinClient,
  refreshToken: string,
  fetchFn: typeof fetch,
): Promise<BuiltinTokens> {
  const { tokens } = await tokenRequest(
    config,
    provider,
    client,
    { grant_type: 'refresh_token', refresh_token: refreshToken },
    fetchFn,
  );
  return { ...tokens, refresh: tokens.refresh ?? refreshToken };
}

/**
 * The claims of an ID token from the provider's token endpoint. It came straight from the
 * provider over TLS in answer to our own code (OpenID Connect Core §3.1.3.7), so its
 * signature isn't checked again here; only its audience is.
 */
function idClaims(idToken: string, clientId: string): Record<string, unknown> | null {
  const part = idToken.split('.')[1];
  if (!part) return null;
  try {
    const claims = JSON.parse(Buffer.from(part, 'base64url').toString('utf8')) as Record<
      string,
      unknown
    >;
    const aud = claims.aud;
    const forUs = Array.isArray(aud) ? aud.includes(clientId) : aud === clientId;
    return forUs ? claims : null;
  } catch {
    return null;
  }
}

const str = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : null);

/**
 * Who signed in: Google from its ID token (`sub`, `email`, `email_verified`); Microsoft from
 * its ID token and Graph (`/me`: Microsoft has verified the address of the account itself);
 * GitHub from `/user` and its verified primary email.
 */
export async function identityOf(
  config: Config,
  provider: BuiltinProvider,
  client: BuiltinClient,
  tokens: BuiltinTokens,
  idToken: string | null,
  fetchFn: typeof fetch,
): Promise<BuiltinIdentity> {
  const get = async (url: string) => {
    const res = await fetchFn(url, {
      headers: {
        authorization: `Bearer ${tokens.access}`,
        accept: 'application/json',
        'user-agent': 'Workspace',
      },
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok)
      throw new BuiltinError(`${PROVIDER_NAMES[provider]} didn’t say who you are`, 'failing');
    return (await res.json()) as unknown;
  };
  if (provider === 'google') {
    const claims = idToken ? idClaims(idToken, client.clientId) : null;
    const sub = str(claims?.sub);
    if (!claims || !sub) throw new BuiltinError('Google didn’t say who you are', 'failing');
    return {
      accountId: sub,
      email: str(claims.email)?.toLowerCase() ?? null,
      emailVerified: claims.email_verified === true || claims.email_verified === 'true',
      name: str(claims.name),
    };
  }
  if (provider === 'microsoft') {
    const claims = idToken ? idClaims(idToken, client.clientId) : null;
    const me = (await get(`${config.builtinOauth.endpoints.microsoft.api}/me`)) as Record<
      string,
      unknown
    >;
    const accountId = str(claims?.oid) ?? str(me.id);
    const email = str(me.mail) ?? str(me.userPrincipalName) ?? str(claims?.email);
    if (!accountId) throw new BuiltinError('Microsoft didn’t say who you are', 'failing');
    return {
      accountId,
      email: email?.toLowerCase() ?? null,
      // The account's own address, which Microsoft verified when it was made.
      emailVerified: email ? true : null,
      name: str(me.displayName),
    };
  }
  const api = config.builtinOauth.endpoints.github.api;
  const user = (await get(`${api}/user`)) as Record<string, unknown>;
  const id = typeof user.id === 'number' ? String(user.id) : str(user.id);
  if (!id) throw new BuiltinError('GitHub didn’t say who you are', 'failing');
  const emails = ((await get(`${api}/user/emails`).catch(() => [])) ?? []) as {
    email?: string;
    primary?: boolean;
    verified?: boolean;
  }[];
  const primary = Array.isArray(emails) ? emails.find((e) => e.primary) : undefined;
  return {
    accountId: id,
    email: str(primary?.email)?.toLowerCase() ?? null,
    emailVerified: primary ? primary.verified === true : null,
    name: str(user.name) ?? str(user.login),
  };
}

/**
 * Tell the provider to forget the sign-in (Disconnect & revoke). Google revokes the token;
 * GitHub removes the grant (with the client's secret); Microsoft has no way for an app to do
 * it, so the caller says so. True when the provider confirmed it.
 */
export async function revokeBuiltin(
  config: Config,
  provider: BuiltinProvider,
  client: BuiltinClient,
  tokens: Pick<BuiltinTokens, 'access' | 'refresh'>,
  fetchFn: typeof fetch,
): Promise<boolean> {
  try {
    if (provider === 'google') {
      const res = await fetchFn(config.builtinOauth.endpoints.google.revoke, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ token: tokens.refresh ?? tokens.access }),
        signal: AbortSignal.timeout(15_000),
      });
      return res.ok;
    }
    if (provider === 'github' && client.clientSecret) {
      const basic = Buffer.from(`${client.clientId}:${client.clientSecret}`).toString('base64');
      const res = await fetchFn(
        `${config.builtinOauth.endpoints.github.api}/applications/${encodeURIComponent(client.clientId)}/grant`,
        {
          method: 'DELETE',
          headers: {
            authorization: `Basic ${basic}`,
            accept: 'application/vnd.github+json',
            'content-type': 'application/json',
            'user-agent': 'Workspace',
          },
          body: JSON.stringify({ access_token: tokens.access }),
          signal: AbortSignal.timeout(15_000),
        },
      );
      return res.status === 204 || res.ok;
    }
  } catch {
    return false;
  }
  return false;
}
