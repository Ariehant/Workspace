/**
 * A feed address with a username and password in it: they're sent (as Basic auth) only to that
 * address's origin, and not on after a redirect to another origin or from https to http.
 */
import { describe, expect, it } from 'vitest';
import { fetchFeed } from './sync';

const FEED = 'BEGIN:VCALENDAR\r\nVERSION:2.0\r\nEND:VCALENDAR\r\n';
const AUTH = `Basic ${Buffer.from('ada:s3cret!').toString('base64')}`;

function fakeFetch(routes: Record<string, () => Response>) {
  const sent: { url: string; auth: string | null; redirect: RequestRedirect | undefined }[] = [];
  const impl = (async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = String(input);
    if (new URL(url).username)
      throw new TypeError('Request cannot be constructed from a URL that includes credentials');
    sent.push({
      url,
      auth: new Headers(init.headers).get('authorization'),
      redirect: init.redirect,
    });
    return routes[url]?.() ?? new Response('Not found', { status: 404 });
  }) as typeof fetch;
  return { fetch: impl, sent };
}
const redirect = (location: string) => new Response(null, { status: 302, headers: { location } });

describe('a feed with a username and password', () => {
  it('sends them to its origin, following same-origin redirects', async () => {
    const fake = fakeFetch({
      'https://feeds.example.com/old.ics': () => redirect('/new.ics'),
      'https://feeds.example.com/new.ics': () => new Response(FEED),
    });
    const read = await fetchFeed(
      'https://ada:s3cret%21@feeds.example.com/old.ics',
      null,
      fake.fetch,
    );
    expect(read?.text).toBe(FEED);
    expect(fake.sent).toEqual([
      { url: 'https://feeds.example.com/old.ics', auth: AUTH, redirect: 'manual' },
      { url: 'https://feeds.example.com/new.ics', auth: AUTH, redirect: 'manual' },
    ]);
  });

  it("doesn't send them on after a redirect to another origin", async () => {
    const fake = fakeFetch({
      'https://feeds.example.com/a.ics': () => redirect('https://cdn.example.net/a.ics'),
      'https://cdn.example.net/a.ics': () => redirect('https://feeds.example.com/b.ics'),
      'https://feeds.example.com/b.ics': () => new Response(FEED),
    });
    await fetchFeed('https://ada:s3cret%21@feeds.example.com/a.ics', null, fake.fetch);
    expect(fake.sent.map((r) => [r.url, r.auth])).toEqual([
      ['https://feeds.example.com/a.ics', AUTH],
      ['https://cdn.example.net/a.ics', null],
      // Back on the feed's origin, but by way of another server's redirect: still without.
      ['https://feeds.example.com/b.ics', null],
    ]);
  });

  it("doesn't send them on after a redirect from https to http", async () => {
    const fake = fakeFetch({
      'https://feeds.example.com/a.ics': () => redirect('http://feeds.example.com/a.ics'),
      'http://feeds.example.com/a.ics': () => new Response(FEED),
    });
    await fetchFeed('https://ada:s3cret%21@feeds.example.com/a.ics', null, fake.fetch);
    expect(fake.sent.map((r) => r.auth)).toEqual([AUTH, null]);
  });

  it('refuses them in an http address', async () => {
    const fake = fakeFetch({});
    await expect(
      fetchFeed('http://ada:pw@feeds.example.com/a.ics', null, fake.fetch),
    ).rejects.toMatchObject({ code: 'forbidden' });
    expect(fake.sent).toEqual([]);
  });

  it('leaves a feed without them to fetch, which follows redirects itself', async () => {
    const fake = fakeFetch({ 'https://feeds.example.com/a.ics': () => new Response(FEED) });
    await fetchFeed('https://feeds.example.com/a.ics', null, fake.fetch);
    expect(fake.sent).toEqual([
      { url: 'https://feeds.example.com/a.ics', auth: null, redirect: 'follow' },
    ]);
  });
});
