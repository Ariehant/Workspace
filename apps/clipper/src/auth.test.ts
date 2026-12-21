import { describe, expect, it } from 'vitest';
import { valueOf, type PropertyInfo } from './api';
import { authorizeUrl, challengeOf, codeFrom, serverOrigin } from './auth';

describe('signing in', () => {
  it('takes a server address as people type it', () => {
    expect(serverOrigin('workspace.example.com')).toBe('https://workspace.example.com');
    expect(serverOrigin(' https://notes.example.com/w/123 ')).toBe('https://notes.example.com');
    expect(serverOrigin('http://127.0.0.1:3000')).toBe('http://127.0.0.1:3000');
    expect(() => serverOrigin('http://notes.example.com')).toThrow('https://');
  });

  it('asks for a clipping token with PKCE (S256)', async () => {
    // RFC 7636's own example.
    expect(await challengeOf('dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk')).toBe(
      'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM',
    );
    const url = new URL(
      authorizeUrl('https://w.example', {
        clientId: 'c1',
        redirectUri: 'https://abc.chromiumapp.org/',
        state: 's',
        challenge: 'x',
      }),
    );
    expect(url.pathname).toBe('/oauth/authorize');
    expect(url.searchParams.get('resource')).toBe('https://w.example/api/clip');
    expect(url.searchParams.get('code_challenge_method')).toBe('S256');
  });

  it('reads the code where the sign-in window ended, and only for its state', () => {
    expect(codeFrom('https://abc.chromiumapp.org/?code=k&state=s&iss=x', 's')).toBe('k');
    expect(() => codeFrom('https://abc.chromiumapp.org/?code=k&state=other', 's')).toThrow();
    expect(() => codeFrom('https://abc.chromiumapp.org/?error=access_denied&state=s', 's')).toThrow(
      'cancelled',
    );
  });
});

describe('form values', () => {
  const p = (type: PropertyInfo['type']): PropertyInfo => ({ id: 'p', name: 'P', type });
  it('sends what the server takes, and nothing for empty fields', () => {
    expect(valueOf(p('select'), 'o1')).toBe('o1');
    expect(valueOf(p('select'), '')).toBeUndefined();
    expect(valueOf(p('multiSelect'), ['a', 'b'])).toEqual(['a', 'b']);
    expect(valueOf(p('multiSelect'), [])).toBeUndefined();
    expect(valueOf(p('person'), 'u1')).toEqual(['u1']);
    expect(valueOf(p('number'), '4.5')).toBe(4.5);
    expect(valueOf(p('checkbox'), true)).toBe(true);
    expect(valueOf(p('checkbox'), false)).toBeUndefined();
    expect(valueOf(p('date'), '2026-12-21')).toBe('2026-12-21');
  });
});
