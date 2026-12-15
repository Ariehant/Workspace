/**
 * Where a CalDAV account's password goes: only to the origin it was connected with. A fake
 * server (a `fetch`) answers discovery, sync and object requests, and some of its answers point
 * elsewhere: a calendar home or calendar on another origin, a redirect to another origin or from
 * https to http, an object's href on another origin, a username and password in an address.
 */
import { describe, expect, it } from 'vitest';
import { Cache } from '../cache';
import { CalendarService } from '../service';
import { CalDavClient, CalDavError, normaliseServer, originFetch } from './dav';

const ORIGIN = 'https://cal.example.com';
const EVIL = 'https://evil.example';
const AUTH = `Basic ${Buffer.from('ada:secret').toString('base64')}`;

type Handler = (req: { method: string; body: string; url: URL }) => Response | undefined;

interface Sent {
  method: string;
  url: string;
  auth: string | null;
}

/** A `fetch` answering by absolute URL; every request is kept, with its credentials. */
function fakeFetch(routes: Record<string, Handler>) {
  const sent: Sent[] = [];
  const impl = (async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = new URL(String(input));
    const headers = new Headers(init.headers);
    const method = (init.method ?? 'GET').toUpperCase();
    sent.push({ method, url: url.href, auth: headers.get('authorization') });
    const body = typeof init.body === 'string' ? init.body : '';
    return routes[url.href]?.({ method, body, url }) ?? new Response('Not found', { status: 404 });
  }) as typeof fetch;
  return { fetch: impl, sent };
}

const multistatus = (...responses: string[]) =>
  new Response(
    `<?xml version="1.0" encoding="utf-8"?>
<d:multistatus xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav" xmlns:cs="http://calendarserver.org/ns/">
${responses.join('\n')}
</d:multistatus>`,
    { status: 207, headers: { 'content-type': 'application/xml; charset=utf-8' } },
  );
const response = (href: string, props: string) =>
  `<d:response><d:href>${href}</d:href><d:propstat><d:prop>${props}</d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>`;
const redirect = (status: number, location: string) =>
  new Response(null, { status, headers: { location } });

const ics = (uid: string) =>
  [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'BEGIN:VEVENT',
    `UID:${uid}`,
    'DTSTAMP:20261101T000000Z',
    'DTSTART:20261201T100000Z',
    'DTEND:20261201T110000Z',
    'SUMMARY:Review',
    'END:VEVENT',
    'END:VCALENDAR',
    '',
  ].join('\r\n');

/**
 * A CalDAV server at ORIGIN: its principal, a calendar home (`home`, perhaps elsewhere) and
 * calendars (`calendars`: hrefs), each answering `sync-collection` with `objects` (hrefs).
 */
function server(
  options: {
    root?: string;
    home?: string;
    calendars?: string[];
    objects?: string[];
    extra?: Record<string, Handler>;
  } = {},
) {
  const home = options.home ?? '/dav/calendars/ada/';
  const calendars = options.calendars ?? ['/dav/calendars/ada/work/'];
  const objects = options.objects ?? ['/dav/calendars/ada/work/review.ics'];
  const root = options.root ?? '/';
  const routes: Record<string, Handler> = {
    [new URL(root, ORIGIN).href]: ({ body }) =>
      body.includes('current-user-principal')
        ? multistatus(
            response(
              root,
              '<d:current-user-principal><d:href>/dav/principals/ada/</d:href></d:current-user-principal>',
            ),
          )
        : undefined,
    [`${ORIGIN}/dav/principals/ada/`]: () =>
      multistatus(
        response(
          '/dav/principals/ada/',
          `<c:calendar-home-set><d:href>${home}</d:href></c:calendar-home-set>`,
        ),
      ),
    [new URL(home, ORIGIN).href]: () =>
      multistatus(
        response(home, '<d:resourcetype><d:collection/></d:resourcetype>'),
        ...calendars.map((href, i) =>
          response(
            href,
            `<d:resourcetype><d:collection/><c:calendar/></d:resourcetype><d:displayname>Calendar ${i}</d:displayname><c:supported-calendar-component-set><c:comp name="VEVENT"/></c:supported-calendar-component-set>`,
          ),
        ),
      ),
  };
  for (const href of calendars) {
    routes[new URL(href, ORIGIN).href] = ({ body }) => {
      if (body.includes('supported-report-set'))
        return multistatus(
          response(
            href,
            '<d:supported-report-set><d:supported-report><d:report><d:sync-collection/></d:report></d:supported-report></d:supported-report-set>',
          ),
        );
      if (body.includes('sync-collection'))
        return multistatus(
          ...objects.map((o) => response(o, '<d:getetag>"1"</d:getetag>')),
          '<d:sync-token>token-1</d:sync-token>',
        );
      if (body.includes('calendar-multiget'))
        return multistatus(
          ...objects.map((o, i) =>
            response(
              o,
              `<d:getetag>"1"</d:getetag><c:calendar-data>${ics(`event-${i}`)}</c:calendar-data>`,
            ),
          ),
        );
      return undefined;
    };
  }
  return fakeFetch({ ...routes, ...options.extra });
}

const client = (fetchImpl: typeof fetch, serverUrl = ORIGIN) =>
  new CalDavClient({ server: serverUrl, username: 'ada', password: 'secret' }, fetchImpl);

/** Nothing (and so no password) went anywhere but ORIGIN. */
const onlyToOrigin = (sent: Sent[]) => {
  expect(sent.length).toBeGreaterThan(0);
  for (const request of sent) expect(new URL(request.url).origin).toBe(ORIGIN);
};

describe('CalDAV requests go only to the approved origin', () => {
  it('discovers same-origin relative hrefs, sending the password with each request', async () => {
    const fake = server();
    const calendars = await client(fake.fetch).calendars();
    expect(calendars.map((c) => c.url)).toEqual([`${ORIGIN}/dav/calendars/ada/work/`]);
    onlyToOrigin(fake.sent);
    expect(fake.sent.every((r) => r.auth === AUTH)).toBe(true);

    const changes = await client(fake.fetch).changes(calendars[0]!.url, null, []);
    expect(changes.changed.map((o) => o.href)).toEqual([
      `${ORIGIN}/dav/calendars/ada/work/review.ics`,
    ]);
    onlyToOrigin(fake.sent);
  });

  it('refuses a calendar home on another origin (nothing is sent there)', async () => {
    const fake = server({ home: `${EVIL}/calendars/ada/` });
    const dav = client(fake.fetch);
    await expect(dav.calendars()).rejects.toMatchObject({ code: 'elsewhere' });
    expect(dav.elsewhere).toBe(`${EVIL}/calendars/ada/`);
    onlyToOrigin(fake.sent);
  });

  it('refuses a calendar href on another origin in a multistatus', async () => {
    const fake = server({ calendars: ['/dav/calendars/ada/work/', `${EVIL}/steal/`] });
    const dav = client(fake.fetch);
    await expect(dav.calendars()).rejects.toBeInstanceOf(CalDavError);
    expect(dav.elsewhere).toBe(`${EVIL}/steal/`);
    onlyToOrigin(fake.sent);
  });

  it('leaves out objects whose hrefs are on another origin, and never asks for them', async () => {
    const fake = server({
      objects: [
        '/dav/calendars/ada/work/review.ics',
        `${EVIL}/dav/calendars/ada/work/other.ics`,
        `https://ada:secret@cal.example.com/dav/calendars/ada/work/userinfo.ics`,
      ],
    });
    const dav = client(fake.fetch);
    const changes = await dav.changes(`${ORIGIN}/dav/calendars/ada/work/`, null, []);
    expect(changes.changed.map((o) => o.href)).toEqual([
      `${ORIGIN}/dav/calendars/ada/work/review.ics`,
    ]);
    onlyToOrigin(fake.sent);

    await expect(dav.get(`${EVIL}/dav/calendars/ada/work/other.ics`)).rejects.toMatchObject({
      code: 'elsewhere',
    });
    await expect(dav.put(`${EVIL}/x.ics`, ics('x'), undefined)).rejects.toMatchObject({
      code: 'elsewhere',
    });
    await expect(dav.delete(`${EVIL}/x.ics`, null)).rejects.toMatchObject({ code: 'elsewhere' });
    onlyToOrigin(fake.sent);
  });

  it('resolves a relative object href against the server, on the same origin', async () => {
    const fake = fakeFetch({
      [`${ORIGIN}/dav/calendars/ada/work/a.ics`]: () =>
        new Response(ics('a'), { headers: { etag: '"7"' } }),
    });
    const object = await client(fake.fetch).get('/dav/calendars/ada/work/a.ics');
    expect(object).toMatchObject({ etag: '"7"' });
    expect(fake.sent).toEqual([
      { method: 'GET', url: `${ORIGIN}/dav/calendars/ada/work/a.ics`, auth: AUTH },
    ]);
  });

  it('follows a same-origin redirect, and refuses one to another origin', async () => {
    const fake = fakeFetch({
      [`${ORIGIN}/old.ics`]: () => redirect(301, '/new.ics'),
      [`${ORIGIN}/new.ics`]: () => new Response(ics('n')),
      [`${ORIGIN}/moved.ics`]: () => redirect(307, `${EVIL}/moved.ics`),
    });
    const dav = client(fake.fetch);
    expect(await dav.get(`${ORIGIN}/old.ics`)).toMatchObject({ ics: ics('n') });
    await expect(dav.put(`${ORIGIN}/moved.ics`, ics('m'), null)).rejects.toMatchObject({
      code: 'elsewhere',
      url: `${EVIL}/moved.ics`,
    });
    onlyToOrigin(fake.sent);
    expect(fake.sent.map((r) => r.url)).toEqual([
      `${ORIGIN}/old.ics`,
      `${ORIGIN}/new.ics`,
      `${ORIGIN}/moved.ics`,
    ]);
  });

  it('refuses a redirect from https to http on the same host', async () => {
    const fake = fakeFetch({
      [`${ORIGIN}/a.ics`]: () => redirect(302, 'http://cal.example.com/a.ics'),
    });
    await expect(client(fake.fetch).get(`${ORIGIN}/a.ics`)).rejects.toMatchObject({
      code: 'elsewhere',
    });
    expect(fake.sent.map((r) => r.url)).toEqual([`${ORIGIN}/a.ics`]);
  });

  it('refuses a username and password in an address', async () => {
    expect(() => normaliseServer('https://ada:secret@cal.example.com')).toThrow(/username/);
    const fake = fakeFetch({});
    const guarded = originFetch(ORIGIN, fake.fetch);
    await expect(guarded('https://ada:secret@cal.example.com/x')).rejects.toMatchObject({
      code: 'elsewhere',
    });
    const redirected = fakeFetch({
      [`${ORIGIN}/a`]: () => redirect(302, 'https://eve:pw@cal.example.com/b'),
    });
    await expect(originFetch(ORIGIN, redirected.fetch)(`${ORIGIN}/a`)).rejects.toMatchObject({
      code: 'elsewhere',
    });
    expect(fake.sent).toEqual([]);
    expect(redirected.sent.map((r) => r.url)).toEqual([`${ORIGIN}/a`]);
  });

  it('only approves https, or http on this machine', () => {
    expect(() => client(fakeFetch({}).fetch, 'http://cal.example.com')).toThrow(/https/);
    expect(client(fakeFetch({}).fetch, 'http://127.0.0.1:5232').origin).toBe(
      'http://127.0.0.1:5232',
    );
    expect(client(fakeFetch({}).fetch, 'https://cal.example.com:443/dav').origin).toBe(ORIGIN);
  });
});

describe('connecting', () => {
  const service = (fetchImpl: typeof fetch) =>
    new CalendarService({
      cache: new Cache(':memory:'),
      seal: (t) => t,
      unseal: (s) => s,
      secureStorage: () => true,
      zone: () => 'UTC',
      clientOptions: { fetch: fetchImpl },
    });

  it('follows a same-origin .well-known redirect', async () => {
    const fake = server({
      root: '/dav/',
      extra: { [`${ORIGIN}/.well-known/caldav`]: () => redirect(301, '/dav/') },
    });
    const session = await service(fake.fetch).caldavConnect(ORIGIN, 'ada', 'secret');
    expect(session.calendars.map((c) => c.url)).toEqual([`${ORIGIN}/dav/calendars/ada/work/`]);
    expect(fake.sent.some((r) => r.url === `${ORIGIN}/dav/` && r.auth === AUTH)).toBe(true);
    onlyToOrigin(fake.sent);
  });

  it('offers, without sending anything there, a .well-known redirect to another origin', async () => {
    const fake = fakeFetch({
      [`${ORIGIN}/.well-known/caldav`]: () => redirect(301, `${EVIL}/dav/`),
    });
    const error = await service(fake.fetch)
      .caldavConnect(ORIGIN, 'ada', 'secret')
      .catch((e: unknown) => e);
    expect(error).toMatchObject({ code: 'elsewhere', url: `${EVIL}/dav` });
    expect((error as Error).message).toContain(EVIL);
    onlyToOrigin(fake.sent);
  });

  it("refuses an http address the server points to (it isn't offered)", async () => {
    const fake = fakeFetch({
      [`${ORIGIN}/.well-known/caldav`]: () => redirect(301, 'http://cal.example.com/dav/'),
    });
    await expect(service(fake.fetch).caldavConnect(ORIGIN, 'ada', 'secret')).rejects.toMatchObject({
      code: 'not_caldav',
      message: expect.stringMatching(/isn't an https/),
    });
    onlyToOrigin(fake.sent);
  });

  it('offers a calendar home on another host (as iCloud has), sending nothing there', async () => {
    const fake = server({ home: `${EVIL}/calendars/ada/` });
    const first = await service(fake.fetch)
      .caldavConnect(ORIGIN, 'ada', 'secret')
      .catch((e: unknown) => e as CalDavError);
    expect(first).toMatchObject({ code: 'elsewhere', url: `${EVIL}/calendars/ada` });
    onlyToOrigin(fake.sent);
  });
});
