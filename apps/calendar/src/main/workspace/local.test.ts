import type { HubLink } from '@workspace/hub/client';
import { describe, expect, it } from 'vitest';
import { hubFetch, isLocalServer, localServer, localWorkspaceOf, LOCAL_ORIGIN } from './local';

const link = (port: number, token: string): HubLink => ({
  port,
  token,
  baseUrl: `http://127.0.0.1:${port}`,
  version: 'test',
  pid: 1,
});

describe("this computer's Workspace", () => {
  it('names a hub workspace in an address, and reads it back', () => {
    const server = localServer('ws-1');
    expect(isLocalServer(server)).toBe(true);
    expect(localWorkspaceOf(server)).toBe('ws-1');
    expect(isLocalServer('https://notes.example.com')).toBe(false);
    expect(localWorkspaceOf('https://notes.example.com/w/ws-1')).toBeNull();
    expect(localWorkspaceOf(`${LOCAL_ORIGIN}/w/../x`)).toBeNull();
  });

  it('sends requests to the hub running now, with its token, and finds a new one once', async () => {
    const calls: { url: string; auth: string | null }[] = [];
    const hubs = [link(1001, 'old'), link(1002, 'new')];
    let connects = 0;
    const base = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const auth = new Headers(init?.headers).get('authorization');
      calls.push({ url, auth });
      // The first hub left: its token no longer works.
      return new Response('{}', { status: url.includes(':1001') ? 401 : 200 });
    }) as typeof fetch;
    const send = hubFetch(async () => hubs[connects++]!, base);

    const res = await send(`${LOCAL_ORIGIN}/w/ws-1/v1/users/me`, {
      headers: { authorization: 'Bearer hub', 'notion-version': '2022-06-28' },
    });
    expect(res.status).toBe(200);
    expect(calls).toEqual([
      { url: 'http://127.0.0.1:1001/w/ws-1/v1/users/me', auth: 'Bearer old' },
      { url: 'http://127.0.0.1:1002/w/ws-1/v1/users/me', auth: 'Bearer new' },
    ]);
    // The new hub is kept for the next request.
    await send(`${LOCAL_ORIGIN}/w/ws-1/v1/search`, { method: 'POST' });
    expect(connects).toBe(2);
    expect(calls.at(-1)!.url).toBe('http://127.0.0.1:1002/w/ws-1/v1/search');
    // Anything else goes out as it is.
    await send('https://notes.example.com/v1/users/me');
    expect(calls.at(-1)).toEqual({ url: 'https://notes.example.com/v1/users/me', auth: null });
  });
});
