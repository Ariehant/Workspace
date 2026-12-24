/** The server's API: same origin with the session cookie, or the phone apps' server (transport.ts). */
import { serverFetch } from './transport';

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

export async function api<T>(method: string, path: string, body?: unknown): Promise<T> {
  let response: Response;
  try {
    // The client header proves this isn't a cross-site form post (the server refuses changes
    // without it); serverFetch adds it, and the apps' bearer token.
    response = await serverFetch(path, {
      method,
      headers: {
        accept: 'application/json',
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch {
    throw new ApiError(0, 'offline', 'Can’t reach the server. Check your connection.');
  }
  if (!response.ok) {
    const data = (await response.json().catch(() => null)) as {
      error?: string;
      message?: string;
    } | null;
    throw new ApiError(
      response.status,
      data?.error ?? 'error',
      data?.message ?? `The server answered ${response.status}.`,
    );
  }
  return (await response.json()) as T;
}

export interface Me {
  id: string;
  email: string;
  name: string;
  avatar: string | null;
  isAdmin: boolean;
}

/** What an invite link is for (`GET /api/invites/<token>`). */
export interface InviteInfo {
  workspace: string;
  email: string;
  role: 'admin' | 'member' | 'guest';
  /** A member's most: Editor ("edit"), Commenter ("comment") or Viewer ("view"). */
  access?: 'edit' | 'comment' | 'view';
  invitedBy: string | null;
  status: 'valid' | 'expired' | 'accepted' | 'revoked';
}

export interface ServerInfo {
  signup: 'open' | 'invite' | 'disabled';
  needsSetup: boolean;
  providers: { id: string; name: string }[];
}

export interface RemoteWorkspace {
  id: string;
  name: string;
  role: string;
}

export const me = async (): Promise<Me | null> => {
  try {
    return (await api<{ user: Me }>('GET', '/api/auth/me')).user;
  } catch (error) {
    if (error instanceof ApiError && error.status === 401) return null;
    throw error;
  }
};

/**
 * Where to go after signing in, when an app (an AI agent connecting over OAuth) sent the
 * person here: only this server's own authorization page.
 */
export function nextAfterSignIn(): string | null {
  const next = new URLSearchParams(location.search).get('next');
  return next && next.startsWith('/oauth/authorize?') && !next.includes('\\') ? next : null;
}
