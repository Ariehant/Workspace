import { GMAIL_API, gmail } from './gmail';
import { GRAPH_API, outlook } from './outlook';
import { toBase64Url } from './mime';
import { MailError, type MailApi, type MailApiOptions, type MailProviderId } from './types';

/** Where a provider signs in and serves mail. Tests swap these for a fake. */
export interface MailEndpoints {
  authorize: string;
  token: string;
  api: string;
}

interface Provider {
  name: string;
  endpoints: MailEndpoints;
  scopes: string[];
  params: Record<string, string>;
}

export const MAIL_PROVIDERS: Record<MailProviderId, Provider> = {
  gmail: {
    name: 'Gmail',
    endpoints: {
      authorize: 'https://accounts.google.com/o/oauth2/v2/auth',
      token: 'https://oauth2.googleapis.com/token',
      api: GMAIL_API,
    },
    // gmail.modify: read, change labels (archive, read/unread) and send; never delete for good.
    scopes: ['openid', 'email', 'https://www.googleapis.com/auth/gmail.modify'],
    // A refresh token every time, and the account picker so a second account can be added.
    params: {
      access_type: 'offline',
      prompt: 'consent select_account',
      include_granted_scopes: 'true',
    },
  },
  outlook: {
    name: 'Outlook',
    endpoints: {
      // `common`: personal Microsoft accounts (Outlook.com, Hotmail) and work or school ones.
      authorize: 'https://login.microsoftonline.com/common/oauth2/v2.0/authorize',
      token: 'https://login.microsoftonline.com/common/oauth2/v2.0/token',
      api: GRAPH_API,
    },
    scopes: ['offline_access', 'openid', 'email', 'User.Read', 'Mail.ReadWrite', 'Mail.Send'],
    params: { prompt: 'select_account' },
  },
};

export const isMailProvider = (value: unknown): value is MailProviderId =>
  value === 'gmail' || value === 'outlook';

export interface MailTokens {
  access: string;
  refresh: string | null;
  /** Epoch milliseconds. */
  expiresAt: number;
}

/** A PKCE verifier and its S256 challenge. */
export async function pkce(): Promise<{ verifier: string; challenge: string }> {
  const verifier = toBase64Url(crypto.getRandomValues(new Uint8Array(32)));
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier));
  return { verifier, challenge: toBase64Url(new Uint8Array(digest)) };
}

export function authorizationUrl(
  provider: MailProviderId,
  o: {
    clientId: string;
    redirectUri: string;
    state: string;
    challenge: string;
    endpoints?: MailEndpoints;
  },
): string {
  const p = MAIL_PROVIDERS[provider];
  const url = new URL((o.endpoints ?? p.endpoints).authorize);
  url.search = new URLSearchParams({
    client_id: o.clientId,
    redirect_uri: o.redirectUri,
    response_type: 'code',
    scope: p.scopes.join(' '),
    state: o.state,
    code_challenge: o.challenge,
    code_challenge_method: 'S256',
    ...p.params,
  }).toString();
  return url.toString();
}

interface TokenOptions {
  clientId: string;
  clientSecret?: string;
  endpoints?: MailEndpoints;
  fetch?: typeof fetch;
}

async function tokenRequest(
  provider: MailProviderId,
  o: TokenOptions,
  form: Record<string, string>,
) {
  const p = MAIL_PROVIDERS[provider];
  const body = new URLSearchParams({ client_id: o.clientId, ...form });
  if (o.clientSecret) body.set('client_secret', o.clientSecret);
  if (provider === 'outlook') body.set('scope', p.scopes.join(' '));
  const res = await (o.fetch ?? fetch)((o.endpoints ?? p.endpoints).token, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
    body,
    signal: AbortSignal.timeout(30_000),
  });
  const json = (await res.json().catch(() => ({}))) as {
    access_token?: string;
    refresh_token?: string;
    expires_in?: number;
    error?: string;
    error_description?: string;
  };
  if (!res.ok || !json.access_token) {
    // invalid_grant: the person revoked access or the refresh token expired; sign in again.
    throw new MailError(
      json.error_description || json.error || `Sign-in failed (${res.status})`,
      401,
    );
  }
  return {
    access: json.access_token,
    refresh: json.refresh_token ?? null,
    expiresAt: Date.now() + (json.expires_in ?? 3600) * 1000,
  } satisfies MailTokens;
}

export const exchangeCode = (
  provider: MailProviderId,
  o: TokenOptions & { code: string; verifier: string; redirectUri: string },
): Promise<MailTokens> =>
  tokenRequest(provider, o, {
    grant_type: 'authorization_code',
    code: o.code,
    code_verifier: o.verifier,
    redirect_uri: o.redirectUri,
  });

/** New tokens; the refresh token stays when the provider doesn't send a new one (Google). */
export async function refreshTokens(
  provider: MailProviderId,
  o: TokenOptions & { refreshToken: string },
): Promise<MailTokens> {
  const t = await tokenRequest(provider, o, {
    grant_type: 'refresh_token',
    refresh_token: o.refreshToken,
  });
  return { ...t, refresh: t.refresh ?? o.refreshToken };
}

/** The provider's mail API, for a token. */
export const mailApi = (provider: MailProviderId, options: MailApiOptions): MailApi =>
  provider === 'gmail' ? gmail(options) : outlook(options);
