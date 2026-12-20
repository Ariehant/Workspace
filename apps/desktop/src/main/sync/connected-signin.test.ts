import { describe, expect, it } from 'vitest';
import { connectedSignIn, sendableSignInUrl } from './connected-signin';

/** The server's side, and a browser that comes back with `back(state, redirect)`. */
function fakes(back: (state: string, redirect: string) => string | null) {
  const calls: { path: string; body: unknown }[] = [];
  const opened: string[] = [];
  return {
    calls,
    opened,
    deps: {
      timeoutMs: 2000,
      async call(_method: 'POST', path: string, body: unknown) {
        calls.push({ path, body });
        if (path.endsWith('/connect')) {
          const port = (body as { desktopPort: number }).desktopPort;
          const url = new URL('https://github.example/login/oauth/authorize');
          url.searchParams.set('state', 'st-1');
          url.searchParams.set('redirect_uri', `http://127.0.0.1:${port}/callback`);
          return { authorizationUrl: url.href };
        }
        return { ok: true, pluginId: 'p1', app: 'GitHub', account: 'ada@github.example' };
      },
      async openExternal(url: string) {
        opened.push(url);
        const u = new URL(url);
        const to = back(u.searchParams.get('state')!, u.searchParams.get('redirect_uri')!);
        // The browser follows the provider's redirect to the listener.
        if (to)
          void fetch(to).then(
            (r) => r.body?.cancel(),
            () => {},
          );
      },
    },
  };
}

describe('connecting an app from the desktop', () => {
  it('asks the server where to sign in, opens it, and hands the code back', async () => {
    const f = fakes((state, redirect) => `${redirect}?code=c-9&state=${state}`);
    const done = await connectedSignIn(f.deps, 'p1');
    expect(done).toEqual({ pluginId: 'p1', app: 'GitHub', account: 'ada@github.example' });
    expect(f.opened).toHaveLength(1);
    expect(f.calls[1]).toEqual({
      path: 'plugins/oauth/loopback-finish',
      body: { code: 'c-9', state: 'st-1' },
    });
  });

  it('refuses an answer for another sign-in (and never hands it over)', async () => {
    const f = fakes((_state, redirect) => `${redirect}?code=evil&state=other`);
    await expect(connectedSignIn(f.deps, 'p1')).rejects.toThrow(/another sign-in/);
    expect(f.calls.map((c) => c.path)).toEqual(['plugins/p1/connect']);
  });

  it('times out when the browser never comes back', async () => {
    const f = fakes(() => null);
    f.deps.timeoutMs = 100;
    await expect(connectedSignIn(f.deps, 'p1')).rejects.toThrow(/too long/);
  });

  it('opens only web sign-in pages', () => {
    expect(sendableSignInUrl('https://accounts.google.com/o/oauth2/v2/auth')).not.toBeNull();
    expect(sendableSignInUrl('http://127.0.0.1:9999/auth')).not.toBeNull();
    expect(sendableSignInUrl('http://evil.example/auth')).toBeNull();
    expect(sendableSignInUrl('javascript:alert(1)')).toBeNull();
    expect(sendableSignInUrl('file:///etc/passwd')).toBeNull();
  });
});
