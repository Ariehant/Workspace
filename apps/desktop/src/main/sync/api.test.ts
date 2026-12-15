import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApiError, ServerApi, normalizeServerUrl } from './api';

describe('normalizeServerUrl', () => {
  it('adds https:// and drops the trailing slash', () => {
    expect(normalizeServerUrl(' notes.example.com/ ')).toBe('https://notes.example.com');
    expect(normalizeServerUrl('https://notes.example.com/team/')).toBe(
      'https://notes.example.com/team',
    );
  });

  it('allows plain HTTP to this computer only', () => {
    expect(normalizeServerUrl('http://127.0.0.1:3000')).toBe('http://127.0.0.1:3000');
    expect(normalizeServerUrl('http://localhost:3000/')).toBe('http://localhost:3000');
    expect(normalizeServerUrl('http://[::1]:3000')).toBe('http://[::1]:3000');
    expect(() => normalizeServerUrl('http://notes.example.com')).toThrow(
      "This server isn't using HTTPS, so signing in would send your password unprotected. Use its https:// address.",
    );
    expect(() => normalizeServerUrl('http://192.168.1.5:3000')).toThrow(ApiError);
  });

  it('refuses other schemes and a name or password in the address', () => {
    expect(() => normalizeServerUrl('ftp://notes.example.com')).toThrow(/like https:\/\//);
    expect(() => normalizeServerUrl('https://ada:pw@notes.example.com')).toThrow(
      /name and password/,
    );
    expect(() => normalizeServerUrl('http://127.0.0.1@notes.example.com')).toThrow(ApiError);
  });
});

describe('ServerApi', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('sends nothing to a plain-HTTP server saved earlier', async () => {
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    const api = new ServerApi('http://notes.example.com', 'secret');
    await expect(api.me()).rejects.toMatchObject({ code: 'insecure' });
    await expect(api.hasFile('w', 'f')).rejects.toMatchObject({ code: 'insecure' });
    await expect(api.getFile('w', 'f')).rejects.toMatchObject({ code: 'insecure' });
    expect(fetch).not.toHaveBeenCalled();
  });

  it("doesn't follow a redirect that would take the token elsewhere", async () => {
    const fetch = vi.fn(
      async (_url: string, _init?: RequestInit) =>
        new Response(null, { status: 302, headers: { location: 'http://notes.example.com/x' } }),
    );
    vi.stubGlobal('fetch', fetch);
    const api = new ServerApi('https://notes.example.com', 'secret');
    await expect(api.me()).rejects.toMatchObject({ code: 'insecure' });
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetch.mock.calls[0]![1]).toMatchObject({ redirect: 'manual' });
  });
});
