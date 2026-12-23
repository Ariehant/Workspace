import { randomBytes } from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { ServerContext } from '../context';
import { CLIENT_HEADER, isAppOrigin, mediaToken, requireUser } from './context';

/**
 * What the phone apps need from the server, besides the API itself:
 *
 * - CORS for their pages' origins (`APP_ORIGINS`), bearer tokens only: no credentials, so a
 *   browser never sends the cookie with them, and `authenticate` ignores one anyway;
 * - a sync ticket, because a WebView's WebSocket can't send an Authorization header: the app
 *   asks for one with its token and opens the socket with `?ticket=` within 30 seconds;
 * - a media token, for images and files in the page (see `mediaToken`).
 */

/** Tickets last this long and open one socket. */
export const SYNC_TICKET_TTL_MS = 30_000;
const MAX_TICKETS = 10_000;

/** Sync tickets waiting to be used, in this server's memory. */
export class SyncTickets {
  private readonly tickets = new Map<string, { token: string; expires: number }>();

  /** A ticket for the session `token`. */
  issue(token: string, now = Date.now()): string {
    if (this.tickets.size >= MAX_TICKETS) this.purge(now);
    // Still full of live tickets: drop the oldest (a Map keeps insertion order).
    if (this.tickets.size >= MAX_TICKETS) {
      const oldest = this.tickets.keys().next().value;
      if (oldest !== undefined) this.tickets.delete(oldest);
    }
    const ticket = randomBytes(32).toString('base64url');
    this.tickets.set(ticket, { token, expires: now + SYNC_TICKET_TTL_MS });
    return ticket;
  }

  /** The session token a ticket was issued for; null when unknown, used or expired. */
  take(ticket: string, now = Date.now()): string | null {
    const found = this.tickets.get(ticket);
    if (!found) return null;
    this.tickets.delete(ticket);
    return found.expires >= now ? found.token : null;
  }

  private purge(now: number) {
    for (const [ticket, { expires }] of this.tickets) {
      if (expires < now) this.tickets.delete(ticket);
    }
  }
}

const ALLOW_HEADERS = `authorization, content-type, ${CLIENT_HEADER}`;
const ALLOW_METHODS = 'GET, HEAD, POST, PUT, PATCH, DELETE, OPTIONS';

export function appClientRoutes(app: FastifyInstance, ctx: ServerContext, tickets: SyncTickets) {
  const signedIn = requireUser(ctx);

  // CORS for the apps' pages, on the API (the clipper answers its own).
  app.addHook('onRequest', async (request: FastifyRequest, reply: FastifyReply) => {
    const origin = request.headers.origin;
    if (!isAppOrigin(origin) || !request.url.startsWith('/api/')) return;
    if (request.url.startsWith('/api/clip')) return;
    reply
      .header('access-control-allow-origin', origin)
      .header('access-control-expose-headers', 'content-disposition, content-length, content-range')
      .header('vary', 'origin');
    if (request.method === 'OPTIONS' && request.headers['access-control-request-method']) {
      return reply
        .header('access-control-allow-headers', ALLOW_HEADERS)
        .header('access-control-allow-methods', ALLOW_METHODS)
        .header('access-control-max-age', '600')
        .code(204)
        .send();
    }
  });

  /** A one-time ticket to open the sync socket with (`/sync?ticket=`), for a token's app. */
  app.post('/api/sync/ticket', { preHandler: signedIn }, async (request, reply) => {
    if (request.auth!.via !== 'bearer') {
      return reply
        .code(400)
        .send({ error: 'bearer_only', message: 'Tickets are for apps signed in with a token.' });
    }
    const token = /^Bearer\s+(\S+)$/i.exec(request.headers.authorization ?? '')![1]!;
    return { ticket: tickets.issue(token), expiresInMs: SYNC_TICKET_TTL_MS };
  });

  /** A media token for the session (`?media=` on file addresses). */
  app.post('/api/auth/media-token', { preHandler: signedIn }, async (request, reply) => {
    if (request.auth!.via !== 'bearer') {
      return reply
        .code(400)
        .send({
          error: 'bearer_only',
          message: 'Media tokens are for apps signed in with a token.',
        });
    }
    const token = /^Bearer\s+(\S+)$/i.exec(request.headers.authorization ?? '')![1]!;
    return mediaToken(request.auth!.session, token);
  });
}
