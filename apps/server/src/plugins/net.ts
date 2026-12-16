/**
 * How the server reaches a plugin (another app's MCP server, and its sign-in): the webhook
 * rules, applied to every connection the request makes.
 *
 * - https only (unless the server allows http, for development).
 * - Every address a name resolves to is checked, and the connection goes to the one checked
 *   (no second lookup a rebinding DNS server could change); loopback, private, link-local,
 *   CGNAT, multicast and reserved addresses (cloud metadata among them) are refused unless
 *   the server allows its own network. This holds for redirects too: each hop connects here.
 * - Timeouts (30 s for headers, 60 s between body chunks), and at most 10 MB read.
 */
import type { LookupAddress } from 'node:dns';
import { lookup } from 'node:dns';
import { isIP } from 'node:net';
import { Agent, buildConnector, fetch as undiciFetch } from 'undici';
import { isPrivateAddress } from '../webhooks/deliver';

export interface NetOptions {
  allowPrivate: boolean;
  allowHttp: boolean;
}

export type GuardedFetch = (url: string | URL, init?: RequestInit) => Promise<Response>;

export class BlockedAddressError extends Error {}

const MAX_RESPONSE = 10 * 1024 * 1024;

/** Is this plugin address acceptable to save (scheme and shape; addresses are checked later)? */
export function pluginUrlProblem(raw: string, options: NetOptions): string | null {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return 'Not a valid address';
  }
  if (url.protocol !== 'https:' && !(options.allowHttp && url.protocol === 'http:')) {
    return 'Plugins must use https';
  }
  if (url.username || url.password) return 'No credentials in the address';
  if (url.hash) return 'No # part in the address';
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (!options.allowPrivate && isIP(host) && isPrivateAddress(host)) {
    return `${host} is a private address`;
  }
  return null;
}

/** A body that stops (with an error) past `limit` bytes. */
function capped(body: ReadableStream<Uint8Array>, limit: number): ReadableStream<Uint8Array> {
  let seen = 0;
  return body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        seen += chunk.byteLength;
        if (seen > limit) controller.error(new Error('The response is too large'));
        else controller.enqueue(chunk);
      },
    }),
  );
}

/** A `fetch` that only reaches what plugins may reach. */
export function guardedFetch(options: NetOptions): GuardedFetch {
  const checkedLookup = (
    hostname: string,
    opts: { all?: boolean },
    callback: (...args: unknown[]) => void,
  ) => {
    lookup(hostname, { all: true }, (error, addresses: LookupAddress[]) => {
      if (error) return callback(error);
      if (addresses.length === 0) return callback(new Error(`No address for ${hostname}`));
      if (!options.allowPrivate && addresses.some((a) => isPrivateAddress(a.address))) {
        return callback(new BlockedAddressError(`${hostname} is a private address`));
      }
      const chosen = addresses[0]!;
      if (opts.all) callback(null, [chosen]);
      else callback(null, chosen.address, chosen.family);
    });
  };
  const connect = buildConnector({
    timeout: 10_000,
    lookup: checkedLookup as never,
  });
  const agent = new Agent({
    headersTimeout: 30_000,
    bodyTimeout: 60_000,
    connect: (opts, callback) => {
      if (opts.protocol !== 'https:' && !(options.allowHttp && opts.protocol === 'http:')) {
        return callback(new BlockedAddressError('Plugins must use https'), null);
      }
      const host = opts.hostname.replace(/^\[|\]$/g, '');
      // An address in the URL isn't looked up: check it here.
      if (isIP(host) && !options.allowPrivate && isPrivateAddress(host)) {
        return callback(new BlockedAddressError(`${host} is a private address`), null);
      }
      connect(opts, callback);
    },
  });

  return async (url, init) => {
    const response = (await undiciFetch(String(url), {
      ...(init as object),
      dispatcher: agent,
    } as never)) as unknown as Response;
    if (!response.body) return response;
    return new Response(capped(response.body, MAX_RESPONSE), {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    });
  };
}

/** The message of an error a request ended with (undici wraps the connection's in `cause`). */
export function netErrorMessage(error: unknown): string {
  let e: unknown = error;
  for (let i = 0; i < 4 && e instanceof Error; i++) {
    if (e instanceof BlockedAddressError) return e.message;
    e = (e as { cause?: unknown }).cause;
  }
  return error instanceof Error ? error.message : String(error);
}
