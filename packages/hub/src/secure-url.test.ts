import { describe, expect, it } from 'vitest';
import {
  INSECURE_SERVER_MESSAGE,
  InsecureUrlError,
  credentialUrlProblem,
  fetchWithCredentials,
  isLoopbackHost,
} from './secure-url';

describe('credentialUrlProblem', () => {
  it.each([
    'https://notes.example.com',
    'https://notes.example.com:8443/team',
    'wss://notes.example.com/api/sync/w1',
    'HTTPS://NOTES.EXAMPLE.COM',
    'http://127.0.0.1:3000',
    'http://127.1',
    'http://127.255.255.254/x',
    'http://2130706433',
    'http://0x7f.0.0.1',
    'http://localhost:8080',
    'http://LOCALHOST',
    'http://localhost.:8080',
    'http://[::1]:3000',
    'http://[0:0:0:0:0:0:0:1]',
    'http://[::ffff:127.0.0.1]',
    'http://[::ffff:127.10.0.1]',
    'ws://127.0.0.1:4000/api/sync/w1',
  ])('allows %s', (url) => {
    expect(credentialUrlProblem(url)).toBeNull();
  });

  it.each([
    'http://notes.example.com',
    'http://192.168.1.10:3000',
    'http://10.0.0.1',
    'http://0.0.0.0:3000',
    'http://[::]',
    'http://[::ffff:10.0.0.1]',
    'http://[::2]',
    'http://128.0.0.1',
    'http://localhost.example.com',
    'http://127.0.0.1.nip.io',
    'http://mylocalhost',
    'ws://notes.example.com/api/sync/w1',
  ])('refuses plain HTTP to another computer: %s', (url) => {
    expect(credentialUrlProblem(url)).toBe(INSECURE_SERVER_MESSAGE);
  });

  it('refuses a name or password in the address', () => {
    expect(credentialUrlProblem('https://ada:secret@notes.example.com')).toMatch(
      /name and password/,
    );
    expect(credentialUrlProblem('http://ada@127.0.0.1:3000')).toMatch(/name and password/);
    // Looks local, isn't: the host is evil.example.
    expect(credentialUrlProblem('http://127.0.0.1@evil.example')).not.toBeNull();
    expect(credentialUrlProblem('http://localhost:x@evil.example')).not.toBeNull();
  });

  it('refuses other schemes and nonsense', () => {
    expect(credentialUrlProblem('ftp://notes.example.com')).toMatch(/https:\/\//);
    expect(credentialUrlProblem('file:///etc/passwd')).toMatch(/https:\/\//);
    expect(credentialUrlProblem('javascript:alert(1)')).toMatch(/https:\/\//);
    expect(credentialUrlProblem('webcal://example.com/feed.ics')).toMatch(/https:\/\//);
    expect(credentialUrlProblem('notes.example.com')).toMatch(/valid address/);
    expect(credentialUrlProblem('')).toMatch(/valid address/);
  });

  it('knows loopback hosts as URL writes them', () => {
    expect(isLoopbackHost('localhost')).toBe(true);
    expect(isLoopbackHost('LocalHost.')).toBe(true);
    expect(isLoopbackHost('127.0.0.1')).toBe(true);
    expect(isLoopbackHost('[::1]')).toBe(true);
    expect(isLoopbackHost('[::ffff:7f00:1]')).toBe(true);
    expect(isLoopbackHost('::1')).toBe(false);
    expect(isLoopbackHost('localhost.localdomain')).toBe(false);
  });
});

describe('fetchWithCredentials', () => {
  type Hop = { url: string; init: RequestInit };
  /** A fetch answering from a table of URL → response. */
  function fake(routes: Record<string, () => Response>) {
    const hops: Hop[] = [];
    const fn = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      hops.push({ url, init: init ?? {} });
      const route = routes[url];
      if (!route) throw new Error(`unexpected ${url}`);
      return route();
    }) as typeof fetch;
    return { fn, hops };
  }
  const redirect = (status: number, location: string) => () =>
    new Response(null, { status, headers: { location } });

  it('refuses an insecure URL before sending anything', async () => {
    const f = fake({});
    await expect(
      fetchWithCredentials(f.fn, 'http://notes.example.com/api/auth/me', {
        headers: { authorization: 'Bearer t' },
      }),
    ).rejects.toThrow(InsecureUrlError);
    expect(f.hops).toEqual([]);
  });

  it('follows a redirect within the same origin, never letting fetch follow it', async () => {
    const f = fake({
      'https://a.example/old': redirect(301, '/new'),
      'https://a.example/new': () => new Response('ok'),
    });
    const res = await fetchWithCredentials(f.fn, 'https://a.example/old', {
      headers: { authorization: 'Bearer t' },
    });
    expect(await res.text()).toBe('ok');
    expect(f.hops.map((h) => h.url)).toEqual(['https://a.example/old', 'https://a.example/new']);
    expect(f.hops.every((h) => h.init.redirect === 'manual')).toBe(true);
  });

  it('refuses a redirect to http, or to another origin', async () => {
    const down = fake({ 'https://a.example/x': redirect(302, 'http://a.example/x') });
    await expect(fetchWithCredentials(down.fn, 'https://a.example/x')).rejects.toThrow(
      /sent the request on to http:\/\/a\.example/,
    );
    expect(down.hops).toHaveLength(1);
    const away = fake({ 'https://a.example/x': redirect(307, 'https://b.example/x') });
    await expect(fetchWithCredentials(away.fn, 'https://a.example/x')).rejects.toThrow(
      InsecureUrlError,
    );
    expect(away.hops).toHaveLength(1);
    // A local server can't send it elsewhere either.
    const local = fake({ 'http://127.0.0.1:3000/x': redirect(302, 'http://example.com/x') });
    await expect(fetchWithCredentials(local.fn, 'http://127.0.0.1:3000/x')).rejects.toThrow(
      InsecureUrlError,
    );
  });

  it('turns a POST into a GET after a 303, keeps it after a 307', async () => {
    const f = fake({
      'https://a.example/a': redirect(303, '/b'),
      'https://a.example/b': redirect(307, '/c'),
      'https://a.example/c': () => new Response('done'),
    });
    await fetchWithCredentials(f.fn, 'https://a.example/a', {
      method: 'POST',
      body: '{}',
      headers: { 'content-type': 'application/json', authorization: 'Bearer t' },
    });
    expect(f.hops.map((h) => h.init.method)).toEqual(['POST', 'GET', 'GET']);
    expect(f.hops[1]!.init.body).toBeUndefined();
    expect(new Headers(f.hops[1]!.init.headers).get('content-type')).toBeNull();
    expect(new Headers(f.hops[1]!.init.headers).get('authorization')).toBe('Bearer t');
  });

  it('gives up after a few redirects', async () => {
    const f = fake({ 'https://a.example/loop': redirect(302, '/loop') });
    await expect(fetchWithCredentials(f.fn, 'https://a.example/loop')).rejects.toThrow(/too many/);
  });

  it("keeps a caller's manual redirect", async () => {
    const f = fake({ 'https://a.example/x': redirect(302, 'https://b.example/') });
    const res = await fetchWithCredentials(f.fn, 'https://a.example/x', { redirect: 'manual' });
    expect(res.status).toBe(302);
  });
});
