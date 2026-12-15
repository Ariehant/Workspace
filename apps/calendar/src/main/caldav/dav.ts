/**
 * A CalDAV server (HANDOFF.md 5): Nextcloud, Fastmail, Radicale, iCloud, with a username and an
 * app password (HTTP Basic, so only over HTTPS unless the server is this machine).
 *
 * tsdav finds the account's calendars (`.well-known/caldav`, the principal, its calendar home)
 * and reads changes (`sync-collection`, or ETags where a server has no sync tokens). Writes are
 * plain `PUT` and `DELETE` with `If-Match` (or `If-None-Match: *` to create), sent here so their
 * status codes and ETags are ours to read.
 *
 * The password only goes to the account's approved origin: the scheme, host and port of the
 * server address it was connected with (https, or http on this machine only: the shared
 * `credentialUrlProblem` check). Every request, tsdav's included, goes through `originFetch`,
 * which refuses any other origin, follows redirects itself (refusing one to another origin,
 * which an https to http one always is), and so covers the addresses the server hands back
 * (`.well-known`, the principal, the calendar home, calendars' and events' hrefs).
 */
import { InsecureUrlError, credentialUrlProblem } from '@workspace/hub/client';
import { createDAVClient, type DAVCalendar, type DAVObject } from 'tsdav';

export class CalDavError extends Error {
  constructor(
    /** `network`, `unauthorized`, `not_found`, `forbidden`, `precondition_failed`, `server`. */
    readonly code:
      | 'network'
      | 'unauthorized'
      | 'not_found'
      | 'forbidden'
      | 'precondition_failed'
      | 'not_caldav'
      | 'insecure'
      | 'elsewhere'
      | 'server',
    message: string,
    readonly status: number | null = null,
    /** For `elsewhere`: the address the server pointed to (nothing was sent there). */
    readonly url: string | null = null,
  ) {
    super(message);
    this.name = 'CalDavError';
  }
}

export interface CalDavCredentials {
  server: string;
  username: string;
  password: string;
}

/** A calendar on the server, as the connect dialog lists it. */
export interface RemoteCalendar {
  url: string;
  name: string;
  /** `#rrggbb`, or null. */
  colour: string | null;
  /** An IANA zone from the calendar's `calendar-timezone`, or null. */
  timeZone: string | null;
}

/** An event resource on the server: its address, version and iCalendar text. */
export interface RemoteObject {
  href: string;
  etag: string | null;
  ics: string;
}

/** `https://cloud.example.com` (or with a path), checked; HTTP only for this machine. */
export function normaliseServer(input: string): string {
  let url: URL;
  try {
    url = new URL(/^[a-z]+:\/\//i.test(input.trim()) ? input.trim() : `https://${input.trim()}`);
  } catch {
    throw new CalDavError('not_caldav', "That isn't a server address.");
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:')
    throw new CalDavError('not_caldav', 'Use an https:// address.');
  if (url.username || url.password)
    throw new CalDavError(
      'not_caldav',
      'Leave the username and password out of the server address (they have their own boxes).',
    );
  // The password goes with every request: HTTPS, unless the server is this machine.
  const insecure = credentialUrlProblem(url);
  if (insecure) throw new CalDavError('insecure', insecure);
  url.hash = '';
  url.search = '';
  return url.href.replace(/\/$/, '');
}

/**
 * The origin an account's password may be sent to: its server address's scheme, host and port
 * (an account saved before origins were checked gets it from its saved address the same way).
 */
export function approvedOrigin(server: string): string {
  const url = new URL(server);
  const insecure = credentialUrlProblem(url);
  if (insecure) throw new CalDavError('insecure', insecure);
  return url.origin;
}

const MAX_REDIRECTS = 10;

/**
 * A `fetch` that sends only to `origin`. A request to anywhere else (or with a username and
 * password in its address) is refused before anything is sent, and `refused` hears the address.
 * Redirects are followed here, one hop at a time, each checked the same way; a caller asking
 * for `redirect: 'manual'` (tsdav's `.well-known` lookup) gets the redirect itself, and its next
 * request is checked when it's made.
 */
export function originFetch(
  origin: string,
  fetchImpl: typeof fetch,
  refused: (url: string) => void = () => {},
): typeof fetch {
  const check = (target: URL) => {
    if (target.origin === origin && !target.username && !target.password) return;
    const shown = new URL(target.href);
    shown.username = '';
    shown.password = '';
    if (shown.origin !== origin) refused(shown.href);
    throw new CalDavError(
      'elsewhere',
      shown.origin === origin
        ? "The server pointed to an address with a username and password in it, so it wasn't used."
        : `The server pointed to another address (${shown.origin}), so nothing was sent there. The password is only sent to ${origin}.`,
      null,
      shown.href,
    );
  };
  return async (input, init = {}) => {
    if (typeof input !== 'string' && !(input instanceof URL))
      throw new TypeError('Only a URL can be fetched here.');
    let url = new URL(input);
    check(url);
    let request: RequestInit = { ...init, redirect: 'manual' };
    for (let hops = 0; ; hops++) {
      const res = await fetchImpl(url.href, request);
      const location = res.status >= 300 && res.status < 400 && res.headers.get('location');
      if (res.type === 'opaqueredirect')
        throw new CalDavError('server', "The server's redirect couldn't be checked.");
      if (!location || init.redirect === 'manual') return res;
      if (init.redirect === 'error') throw new TypeError('The server redirected the request.');
      if (hops >= MAX_REDIRECTS)
        throw new CalDavError('server', 'The server redirected too many times.');
      await res.body?.cancel().catch(() => {});
      url = new URL(location, url);
      check(url); // Another origin, or https to http, is refused here.
      const method = (request.method ?? 'GET').toUpperCase();
      if (
        (res.status === 303 && method !== 'HEAD') ||
        ((res.status === 301 || res.status === 302) && method === 'POST')
      )
        request = { ...request, method: 'GET', body: undefined };
    }
  };
}

/** Whether `href` (resolved against `base`) is on `origin`. */
export function onOrigin(href: string, base: string, origin: string): boolean {
  try {
    const url = new URL(href, base);
    return url.origin === origin && !url.username && !url.password;
  } catch {
    return false;
  }
}

function errorFromStatus(status: number, what: string): CalDavError {
  if (status === 401)
    return new CalDavError('unauthorized', 'The server refused the username or app password.', 401);
  if (status === 403) return new CalDavError('forbidden', `The server doesn't allow ${what}.`, 403);
  if (status === 404 || status === 410)
    return new CalDavError('not_found', `The server has no such ${what}.`, status);
  if (status === 412)
    return new CalDavError('precondition_failed', 'It changed on the server.', 412);
  return new CalDavError('server', `The server answered ${status} for ${what}.`, status);
}

/** tsdav's failures as ours (it throws plain errors, with the status in the message). */
function asCalDavError(error: unknown, what: string): CalDavError {
  if (error instanceof CalDavError) return error;
  if (error instanceof InsecureUrlError) return new CalDavError('insecure', error.message);
  const message = error instanceof Error ? error.message : String(error);
  if (
    error instanceof TypeError ||
    /fetch failed|ECONNREFUSED|ENOTFOUND|ETIMEDOUT|network/i.test(message)
  )
    return new CalDavError('network', "Couldn't reach the server.");
  const status = /\b(401|403|404|410|412|5\d\d)\b/.exec(message)?.[1];
  if (status) return errorFromStatus(Number(status), what);
  if (/Invalid credentials|unauthori[sz]ed/i.test(message)) return errorFromStatus(401, what);
  if (/cannot find (homeUrl|rootUrl|principalUrl)|no account/i.test(message))
    return new CalDavError('not_caldav', "That server doesn't answer as a CalDAV server.");
  return new CalDavError('server', message);
}

const hexColour = (value: unknown) => {
  const m =
    typeof value === 'string' ? /^#([0-9a-f]{6})(?:[0-9a-f]{2})?$/i.exec(value.trim()) : null;
  return m ? `#${m[1]!.toLowerCase()}` : null;
};

const displayName = (calendar: DAVCalendar) =>
  typeof calendar.displayName === 'string' && calendar.displayName.trim()
    ? calendar.displayName.trim()
    : decodeURIComponent(calendar.url.replace(/\/$/, '').split('/').pop() ?? 'Calendar');

/** The zone a `calendar-timezone` (a VTIMEZONE) names, if it's an IANA one. */
function zoneOf(calendar: DAVCalendar): string | null {
  const tz =
    typeof calendar.timezone === 'string' ? /TZID:([^\r\n]+)/.exec(calendar.timezone)?.[1] : null;
  return tz?.trim() || null;
}

export class CalDavClient {
  private client: ReturnType<typeof createDAVClient> | null = null;
  private readonly auth: string;
  private readonly fetch: typeof fetch;
  /** The only origin requests (and so the password) go to. */
  readonly origin: string;
  /** The first other address the server pointed to (refused), to offer when connecting. */
  elsewhere: string | null = null;

  constructor(
    readonly credentials: CalDavCredentials,
    fetchImpl: typeof fetch = fetch,
  ) {
    this.auth = `Basic ${Buffer.from(`${credentials.username}:${credentials.password}`).toString('base64')}`;
    this.origin = approvedOrigin(credentials.server);
    this.fetch = originFetch(this.origin, fetchImpl, (url) => {
      this.elsewhere ??= url;
    });
  }

  /** tsdav's client, logged in once (it discovers the account's calendar home). */
  private dav() {
    this.client ??= createDAVClient({
      serverUrl: this.credentials.server,
      credentials: { username: this.credentials.username, password: this.credentials.password },
      authMethod: 'Basic',
      defaultAccountType: 'caldav',
      fetch: this.fetch,
    }).catch((error: unknown) => {
      this.client = null; // Try discovery again next time.
      throw asCalDavError(error, 'calendars');
    });
    return this.client;
  }

  /** The account's event calendars. */
  async calendars(): Promise<RemoteCalendar[]> {
    const dav = await this.dav();
    let calendars: DAVCalendar[];
    try {
      calendars = await dav.fetchCalendars();
    } catch (error) {
      throw asCalDavError(error, 'calendars');
    }
    return calendars
      .filter((c) => !c.components?.length || c.components.includes('VEVENT'))
      .filter((c) => onOrigin(c.url, this.credentials.server, this.origin))
      .map((c) => ({
        url: c.url,
        name: displayName(c),
        colour: hexColour(c.calendarColor),
        timeZone: zoneOf(c),
      }));
  }

  /**
   * What changed in a calendar since `syncToken` (everything without one), given the objects
   * kept here (for servers without sync tokens, compared by ETag).
   */
  async changes(
    calendarUrl: string,
    syncToken: string | null,
    known: { href: string; etag: string | null }[],
  ): Promise<{ changed: RemoteObject[]; deleted: string[]; syncToken: string | null }> {
    const dav = await this.dav();
    try {
      const [calendar] = (await dav.fetchCalendars()).filter((c) => sameUrl(c.url, calendarUrl));
      if (!calendar) throw new CalDavError('not_found', 'The server has no such calendar.', 404);
      const result = await dav.smartCollectionSyncDetailed({
        collection: {
          ...calendar,
          syncToken: syncToken ?? undefined,
          objects: known.map((o) => ({ url: o.href, etag: o.etag ?? undefined })),
          objectMultiGet: dav.calendarMultiGet,
          // For servers without sync tokens: every object, compared by ETag.
          fetchObjects: (params?: { collection: DAVCalendar }) =>
            dav.fetchCalendarObjects({ calendar: params!.collection }),
        },
        method: calendar.reports?.includes('syncCollection') ? 'webdav' : 'basic',
      });
      const objects = result.objects as {
        created: DAVObject[];
        updated: DAVObject[];
        deleted: DAVObject[];
      };
      // Objects on another origin are left out: they'd never be read, changed or deleted.
      const here = (o: DAVObject) => onOrigin(o.url, calendar.url, this.origin);
      return {
        changed: [...objects.created, ...objects.updated]
          .filter((o) => typeof o.data === 'string' && here(o))
          .map((o) => ({ href: o.url, etag: o.etag ?? null, ics: o.data as string })),
        deleted: objects.deleted.filter(here).map((o) => o.url),
        syncToken: result.syncToken ?? null,
      };
    } catch (error) {
      throw asCalDavError(error, 'calendar');
    }
  }

  private async request(
    method: string,
    url: string,
    init: { body?: string; headers?: Record<string, string> } = {},
  ) {
    try {
      // An object's address, resolved here; `originFetch` refuses it if it's on another origin.
      return await this.fetch(new URL(url, this.credentials.server), {
        method,
        headers: { authorization: this.auth, ...init.headers },
        ...(init.body !== undefined && { body: init.body }),
        signal: AbortSignal.timeout(30_000),
      });
    } catch (error) {
      if (error instanceof CalDavError) throw error;
      if (error instanceof InsecureUrlError) throw new CalDavError('insecure', error.message);
      throw new CalDavError('network', "Couldn't reach the server.");
    }
  }

  /** One object, now: null if it's gone. */
  async get(href: string): Promise<RemoteObject | null> {
    const res = await this.request('GET', href, { headers: { accept: 'text/calendar' } });
    if (res.status === 404 || res.status === 410) return null;
    if (!res.ok) throw errorFromStatus(res.status, 'event');
    return { href, etag: res.headers.get('etag'), ics: await res.text() };
  }

  /**
   * Write an object: a new one (`etag` undefined: refused if it exists), or a change to the
   * version `etag` names (null: whatever is there). Returns its new ETag, if the server says.
   */
  async put(href: string, ics: string, etag: string | null | undefined): Promise<string | null> {
    const res = await this.request('PUT', href, {
      body: ics,
      headers: {
        'content-type': 'text/calendar; charset=utf-8',
        ...(etag === undefined ? { 'if-none-match': '*' } : etag ? { 'if-match': etag } : {}),
      },
    });
    if (!res.ok) throw errorFromStatus(res.status, 'event');
    return res.headers.get('etag');
  }

  async delete(href: string, etag: string | null): Promise<void> {
    const res = await this.request('DELETE', href, etag ? { headers: { 'if-match': etag } } : {});
    if (res.status === 404 || res.status === 410) return; // Already gone.
    if (!res.ok) throw errorFromStatus(res.status, 'event');
  }
}

/** Two addresses for the same collection (servers differ on trailing slashes and hosts). */
export function sameUrl(a: string, b: string): boolean {
  const path = (u: string) => {
    try {
      return decodeURIComponent(new URL(u, 'http://x').pathname).replace(/\/$/, '');
    } catch {
      return u.replace(/\/$/, '');
    }
  };
  return path(a) === path(b);
}
