/**
 * "This computer's Workspace": a workspace kept by the Workspace desktop on this computer,
 * read and changed through the local hub's `/v1` API (packages/hub) instead of a server.
 *
 * Such an account is a Workspace account whose address is `LOCAL_ORIGIN/w/<workspace>`: the
 * rest of the calendar (the engine, the outbox, setting up calendars) works as with a server.
 * The hub's real address and token change each time it starts, so each request is sent to
 * the hub running now (started if none is).
 */
import type { HubLink } from '@workspace/hub/client';

/** Stands for the local hub in an account's address (never resolved: `.invalid`). */
export const LOCAL_ORIGIN = 'http://this-computer.invalid';

export const localServer = (workspaceId: string) => `${LOCAL_ORIGIN}/w/${workspaceId}`;

export const isLocalServer = (server: string) => server.startsWith(`${LOCAL_ORIGIN}/`);

/** The hub workspace an account's address names, or null for a server's. */
export function localWorkspaceOf(server: string): string | null {
  if (!isLocalServer(server)) return null;
  return /^\/w\/([A-Za-z0-9_-]{1,128})$/.exec(server.slice(LOCAL_ORIGIN.length))?.[1] ?? null;
}

/**
 * A `fetch` for the local hub: `LOCAL_ORIGIN` becomes the running hub's address, with its
 * token. If the hub went away (it leaves once unused), the next one is found or started and
 * the request is sent again, once.
 */
export function hubFetch(
  connect: () => Promise<HubLink>,
  base: typeof fetch = fetch,
): typeof fetch {
  let link: HubLink | null = null;
  const send = (hub: HubLink, input: string, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    headers.set('authorization', `Bearer ${hub.token}`);
    return base(input.replace(LOCAL_ORIGIN, hub.baseUrl), { ...init, headers });
  };
  return async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (!url.startsWith(LOCAL_ORIGIN)) return base(input, init);
    link ??= await connect();
    try {
      const res = await send(link, url, init);
      // Another hub took over (a new token): ask again.
      if (res.status !== 401) return res;
    } catch {
      // Gone: below.
    }
    link = await connect();
    return send(link, url, init);
  };
}
