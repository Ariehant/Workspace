/**
 * Sending a webhook from this device (automations and buttons in a workspace that isn't
 * synced): where it may go, and the request itself.
 *
 * - **Allowed here first.** A webhook goes only to an address allowed on this device: one
 *   typed into an automation or a button here, or allowed by hand. One that arrived with a
 *   document (imported, or synced from someone else while the workspace was on a server)
 *   is held until then, so opening someone's document never starts sending its pages out.
 * - **https.** Plain http, and addresses on this computer or its network (loopback,
 *   private, link-local, CGNAT and reserved ranges, cloud metadata services among them),
 *   need their origin approved explicitly, once (the desktop asks).
 * - **The address checked is the one used.** The host is resolved, every address checked,
 *   and the request connects to the one checked (no second lookup a rebinding DNS server
 *   could change). No redirects are followed; 10 s timeout; the response is not read.
 *
 * The ranges are the server's (`apps/server/src/webhooks/deliver.ts`); keep them alike.
 */
import type { LookupAddress } from 'node:dns';
import { lookup as dnsLookup } from 'node:dns/promises';
import http from 'node:http';
import https from 'node:https';
import { BlockList, isIP } from 'node:net';

export interface Resolved {
  address: string;
  family: number;
}

/** Every address a host name has. */
export type Lookup = (host: string) => Promise<Resolved[]>;

/** POST `body` to `url`, connecting to `address`; resolves with the HTTP status. */
export type Send = (request: {
  url: URL;
  address: Resolved;
  headers: Record<string, string>;
  body: string;
  timeoutMs: number;
}) => Promise<number>;

/** An address a webhook may never go to as it stands (not worth trying again). */
export class WebhookRefused extends Error {}

const blocked = new BlockList();
for (const [net, prefix] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4],
] as const) {
  blocked.addSubnet(net, prefix, 'ipv4');
}
for (const [net, prefix] of [
  ['::', 128],
  ['::1', 128],
  ['64:ff9b::', 96],
  ['100::', 64],
  ['2001:db8::', 32],
  ['fc00::', 7],
  ['fe80::', 10],
  ['ff00::', 8],
] as const) {
  blocked.addSubnet(net, prefix, 'ipv6');
}

/** Is this address on this computer or a private network (or not an address at all)? */
export function isPrivateAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 4) return blocked.check(address, 'ipv4');
  if (family === 6) {
    // IPv4-mapped IPv6 (::ffff:10.0.0.1): judge the IPv4 address.
    const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address);
    if (mapped) return blocked.check(mapped[1]!, 'ipv4');
    return blocked.check(address, 'ipv6');
  }
  return true;
}

/** The webhook address, checked for its form: http(s), no credentials, not too long. */
export function parseWebhookUrl(raw: string): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new WebhookRefused('Not a valid address');
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new WebhookRefused('Not an http(s) address');
  }
  if (url.username || url.password) throw new WebhookRefused('No credentials in the address');
  if (url.href.length > 2048) throw new WebhookRefused('The address is too long');
  return url;
}

const hostOf = (url: URL) => url.hostname.replace(/^\[|\]$/g, '');

/** An address in the URL itself needs no lookup (and isn't given to one). */
const addressesOf = async (host: string, lookup: Lookup): Promise<Resolved[]> =>
  isIP(host) ? [{ address: host, family: isIP(host) }] : lookup(host);

export const defaultLookup: Lookup = (host) => dnsLookup(host, { all: true });

/**
 * Does this address need its origin approved: plain http, or a host that is (or resolves
 * to) an address on this computer or its network? A host that doesn't resolve isn't
 * judged here (it's judged again when sending).
 */
export async function needsApproval(url: URL, lookup: Lookup = defaultLookup): Promise<boolean> {
  if (url.protocol === 'http:') return true;
  try {
    return (await addressesOf(hostOf(url), lookup)).some((a) => isPrivateAddress(a.address));
  } catch {
    return false;
  }
}

/**
 * Where to connect for `url`: refused (`WebhookRefused`) for plain http or a private
 * address unless `approved`; a lookup failure throws a plain error (worth trying again).
 */
export async function resolveTarget(
  url: URL,
  approved: boolean,
  lookup: Lookup = defaultLookup,
): Promise<Resolved> {
  if (url.protocol === 'http:' && !approved) {
    throw new WebhookRefused('Webhooks must use https (or have their address approved here)');
  }
  const host = hostOf(url);
  const addresses = await addressesOf(host, lookup);
  if (addresses.length === 0) throw new Error(`No address for ${host}`);
  if (!approved && addresses.some((a) => isPrivateAddress(a.address))) {
    throw new WebhookRefused(`${host} is on this computer or a private network (not approved)`);
  }
  return addresses[0]!;
}

/** The request itself, over Node's http(s), connecting to the address that was checked. */
export const sendPinned: Send = ({ url, address, headers, body, timeoutMs }) => {
  const client = url.protocol === 'https:' ? https : http;
  return new Promise<number>((resolve, reject) => {
    const request = client.request(
      url,
      {
        method: 'POST',
        // Node asks for every address (`all`) when it may try several, or for one.
        lookup: (_hostname, opts, callback) => {
          if ((opts as { all?: boolean }).all) {
            const cb = callback as (e: Error | null, addresses: LookupAddress[]) => void;
            cb(null, [{ address: address.address, family: address.family }]);
          } else {
            const cb = callback as (e: Error | null, address: string, family: number) => void;
            cb(null, address.address, address.family);
          }
        },
        headers: { ...headers, 'content-length': String(Buffer.byteLength(body)) },
        timeout: timeoutMs,
      },
      (response) => {
        response.resume();
        resolve(response.statusCode ?? 0);
      },
    );
    request.on('timeout', () => request.destroy(new Error('Timed out')));
    request.on('error', reject);
    request.end(body);
  });
};

/** One webhook address as kept in the allowed list (the same however it was typed). */
export function webhookKey(raw: string): string | null {
  try {
    return parseWebhookUrl(raw).href;
  } catch {
    return null;
  }
}
