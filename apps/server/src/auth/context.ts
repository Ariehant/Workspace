import type { Session, SessionKind, User } from '@workspace/storage-remote';
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import type { FastifyReply, FastifyRequest } from 'fastify';
import type { ServerContext } from '../context';
import { randomToken } from './passwords';

export const SESSION_COOKIE = 'ws_session';
/** Browsers must send this on every request that changes something (see `csrfGuard`). */
export const CLIENT_HEADER = 'x-workspace-client';

/** Sessions slide: each one lasts this long after it was last used. */
export const SESSION_TTL_MS: Record<SessionKind, number> = {
  web: 30 * 24 * 3_600_000,
  desktop: 180 * 24 * 3_600_000,
  mobile: 180 * 24 * 3_600_000,
};

/**
 * The pages the phone apps run in (Capacitor's WebView: iOS, then Android). They call the API
 * from another origin with a bearer token, so CORS lets them, never with credentials; and a
 * request from one of them never signs in with a cookie (see `authenticate`).
 */
export const APP_ORIGINS: ReadonlySet<string> = new Set([
  'capacitor://localhost',
  'https://localhost',
]);
export const isAppOrigin = (origin: string | undefined): boolean =>
  origin !== undefined && APP_ORIGINS.has(origin);
/** How often "last seen" (and the expiry) is written back, at most. */
const TOUCH_EVERY_MS = 5 * 60_000;

export interface Auth {
  user: User;
  session: Session;
  /**
   * Where the token came from: a cookie (browser), an Authorization header (desktop, phone),
   * or a media token in the address (a phone app's images; file downloads only).
   */
  via: 'cookie' | 'bearer' | 'media';
}

declare module 'fastify' {
  interface FastifyRequest {
    /** The signed-in user (set by `requireUser`). */
    auth: Auth | null;
  }
}

/** A JSON error: `{ error: code, message }`. */
export function fail(reply: FastifyReply, status: number, error: string, message: string) {
  return reply.code(status).send({ error, message });
}

function bearer(request: FastifyRequest): string | null {
  const header = request.headers.authorization;
  if (!header) return null;
  const match = /^Bearer\s+(\S+)$/i.exec(header);
  return match?.[1] ?? null;
}

/** Find the session for the request's token, if any. */
export async function authenticate(
  ctx: ServerContext,
  request: FastifyRequest,
): Promise<Auth | null> {
  const fromHeader = bearer(request);
  const token =
    fromHeader ??
    (isAppOrigin(request.headers.origin) ? undefined : request.cookies[SESSION_COOKIE]);
  if (!token) return null;
  const found = await ctx.store.accounts.sessionByToken(token);
  if (!found) return null;
  await touch(ctx, found.session);
  return { ...found, via: fromHeader ? 'bearer' : 'cookie' };
}

/** Note a session was used, sliding its expiry (written at most every few minutes). */
export async function touch(ctx: Pick<ServerContext, 'store'>, session: Session): Promise<void> {
  if (Date.now() - session.lastSeenAt.getTime() > TOUCH_EVERY_MS) {
    await ctx.store.accounts.touchSession(session.id, SESSION_TTL_MS[session.kind]);
  }
}

/** preHandler: 401 unless signed in; sets `request.auth`. */
export function requireUser(ctx: ServerContext) {
  return async (request: FastifyRequest, reply: FastifyReply) => {
    request.auth = await authenticate(ctx, request);
    if (!request.auth) return fail(reply, 401, 'unauthenticated', 'Sign in first.');
  };
}

/** How long a media token lasts; the app asks for a new one well before. */
export const MEDIA_TOKEN_TTL_MS = 6 * 3_600_000;

const mediaSignature = (tokenHash: Buffer, sessionId: string, expires: number) =>
  createHmac('sha256', tokenHash).update(`media:${sessionId}:${expires}`).digest('base64url');

/**
 * A media token: lets a phone app show a workspace's images and files with a plain address
 * (an `<img>` can't send a bearer token). It reads files only, for its session's person, and
 * stops working when it expires or the session is signed out. It's signed with the session
 * token's hash, which the server keeps, so it needs no secret of its own.
 */
export function mediaToken(session: Session, token: string, now = Date.now()) {
  const expires = now + MEDIA_TOKEN_TTL_MS;
  const tokenHash = createHash('sha256').update(token).digest();
  return {
    token: `${session.id}.${expires}.${mediaSignature(tokenHash, session.id, expires)}`,
    expiresAt: new Date(expires).toISOString(),
  };
}

/** The signed-in person a media token stands for, or null. */
export async function authenticateMedia(ctx: ServerContext, media: string): Promise<Auth | null> {
  const [sessionId, exp, sig, extra] = media.split('.');
  const expires = Number(exp);
  if (!sessionId || !sig || extra !== undefined || !Number.isSafeInteger(expires)) return null;
  if (expires < Date.now() || expires > Date.now() + MEDIA_TOKEN_TTL_MS) return null;
  if (!/^[0-9a-f-]{36}$/i.test(sessionId)) return null;
  const found = await ctx.store.accounts.sessionById(sessionId);
  if (!found) return null;
  const expected = Buffer.from(mediaSignature(found.tokenHash, sessionId, expires));
  const given = Buffer.from(sig);
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;
  return { user: found.user, session: found.session, via: 'media' };
}

/** preHandler for file downloads: signed in, or a media token in `?media=`. */
export function requireUserOrMedia(ctx: ServerContext) {
  const signedIn = requireUser(ctx);
  return async (request: FastifyRequest, reply: FastifyReply) => {
    const media = (request.query as { media?: unknown } | undefined)?.media;
    if (typeof media === 'string' && media && !bearer(request)) {
      request.auth = await authenticateMedia(ctx, media);
      if (!request.auth) return fail(reply, 401, 'unauthenticated', 'This link has expired.');
      return;
    }
    return signedIn(request, reply);
  };
}

/** preHandler: 403 unless signed in as a server admin. */
export function requireAdmin(ctx: ServerContext) {
  const signedIn = requireUser(ctx);
  return async (request: FastifyRequest, reply: FastifyReply) => {
    await signedIn(request, reply);
    if (reply.sent) return;
    if (!request.auth!.user.isAdmin) return fail(reply, 403, 'forbidden', 'Admins only.');
  };
}

/**
 * Cross-site request forgery: a page on another site can make a browser send our cookie
 * with a form post, but not with a custom header (that needs CORS, which we don't allow).
 * So anything that isn't a plain read must carry the header, unless it authenticates
 * with a bearer token (which browsers never attach on their own).
 */
export function csrfGuard(request: FastifyRequest, reply: FastifyReply, done: () => void) {
  // (A CORS preflight changes nothing; the clipper's is answered by its routes.)
  const safe =
    request.method === 'GET' || request.method === 'HEAD' || request.method === 'OPTIONS';
  if (!safe && request.url.startsWith('/api/') && !bearer(request)) {
    if (!request.headers[CLIENT_HEADER]) {
      void fail(reply, 403, 'csrf', `Requests must carry the ${CLIENT_HEADER} header.`);
      return;
    }
  }
  done();
}

/** Start a session; browsers get it as a cookie, the desktop and phone apps as a token. */
export async function startSession(
  ctx: ServerContext,
  reply: FastifyReply,
  user: User,
  kind: SessionKind,
  deviceName: string,
): Promise<{ token: string; session: Session }> {
  const token = randomToken();
  const session = await ctx.store.accounts.createSession({
    userId: user.id,
    token,
    kind,
    deviceName,
    ttlMs: SESSION_TTL_MS[kind],
  });
  if (kind === 'web') {
    reply.setCookie(SESSION_COOKIE, token, cookieOptions(ctx, SESSION_TTL_MS.web));
  }
  return { token, session };
}

export function cookieOptions(ctx: ServerContext, maxAgeMs: number) {
  return {
    path: '/',
    httpOnly: true,
    sameSite: 'strict' as const,
    secure: ctx.config.publicUrl.startsWith('https:'),
    maxAge: Math.floor(maxAgeMs / 1000),
  };
}

/** What clients see of a user. */
export const publicUser = (user: User) => ({
  id: user.id,
  email: user.email,
  name: user.name,
  avatar: user.avatar,
  isAdmin: user.isAdmin,
});
