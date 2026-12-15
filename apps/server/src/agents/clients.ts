/**
 * The apps (OAuth clients) that ask to connect: registered on the spot (Dynamic Client
 * Registration, RFC 7591), or described by a Client ID Metadata Document, whose https URL
 * is the client id (what the MCP authorization spec prefers).
 *
 * A metadata document is fetched from the open internet, so the fetch is fenced: https only,
 * no redirects, public addresses only (checked on the address actually connected to, so a
 * name that changes what it points to can't reach inside the network), a time limit and a
 * size limit.
 */
import { lookup as dnsLookup, type LookupAddress } from 'node:dns';
import { request as httpsRequest } from 'node:https';
import { BlockList, isIP } from 'node:net';
import type { OAuthClient, PgStore } from '@workspace/storage-remote';

/** A metadata document is read again after this long. */
const METADATA_TTL_MS = 60 * 60_000;
const METADATA_MAX_BYTES = 16 * 1024;
const METADATA_TIMEOUT_MS = 5_000;

export class ClientError extends Error {}

/**
 * Addresses a fetch must never reach (RFC 6890 special-purpose, loopback, private). Two
 * lists: BlockList matches IPv4 addresses against IPv4-mapped IPv6 rules.
 */
const blocked4 = new BlockList();
const blocked6 = new BlockList();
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
] as const)
  blocked4.addSubnet(net, prefix, 'ipv4');
for (const [net, prefix] of [
  ['::', 128],
  ['::1', 128],
  // IPv4-mapped (::ffff:7f00:1 is 127.0.0.1): never by this form.
  ['::ffff:0:0', 96],
  ['64:ff9b::', 96],
  ['100::', 64],
  ['2001:db8::', 32],
  ['fc00::', 7],
  ['fe80::', 10],
  ['ff00::', 8],
] as const)
  blocked6.addSubnet(net, prefix, 'ipv6');

/** Whether an address is one a metadata fetch may connect to. */
export function isPublicAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 4) return !blocked4.check(address, 'ipv4');
  if (family === 6) return !blocked6.check(address, 'ipv6');
  return false;
}

/** Whether a client id is a metadata document URL (https, with a path). */
export function isMetadataClientId(id: string): boolean {
  try {
    const url = new URL(id);
    return url.protocol === 'https:' && url.pathname !== '/' && url.pathname !== '' && !url.hash;
  } catch {
    return false;
  }
}

/**
 * A redirect URI an app may use: https anywhere, or http only to this computer's loopback
 * (desktop and command-line agents receive the code on a local port). No fragments.
 */
export function validRedirectUri(value: unknown): value is string {
  if (typeof value !== 'string' || value.length > 2000) return false;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (url.hash || url.username || url.password) return false;
  if (url.protocol === 'https:') return true;
  return (
    url.protocol === 'http:' &&
    (url.hostname === '127.0.0.1' || url.hostname === '[::1]' || url.hostname === 'localhost')
  );
}

/**
 * Whether a redirect URI matches one the app named: exactly, except that loopback URIs may
 * use any port (RFC 8252: native apps pick a free port each time).
 */
export function redirectAllowed(given: string, registered: readonly string[]): boolean {
  if (registered.includes(given)) return true;
  let url: URL;
  try {
    url = new URL(given);
  } catch {
    return false;
  }
  if (url.protocol !== 'http:') return false;
  return registered.some((r) => {
    try {
      const reg = new URL(r);
      return (
        reg.protocol === 'http:' &&
        reg.hostname === url.hostname &&
        reg.pathname === url.pathname &&
        reg.search === url.search
      );
    } catch {
      return false;
    }
  });
}

export type MetadataFetcher = (url: string) => Promise<unknown>;

/** Fetch a metadata document, within the fences above. */
export const fetchMetadataDocument: MetadataFetcher = (url) =>
  new Promise((resolve, reject) => {
    const target = new URL(url);
    if (target.protocol !== 'https:') return reject(new ClientError('Not an https URL.'));
    if (isIP(target.hostname.replace(/^\[|\]$/g, ''))) {
      return reject(new ClientError('A client id names a host, not an address.'));
    }
    const req = httpsRequest(
      target,
      {
        method: 'GET',
        headers: { accept: 'application/json' },
        timeout: METADATA_TIMEOUT_MS,
        // Checked on the address actually used: a public name can't lead inside.
        lookup: (hostname, options, callback) => {
          dnsLookup(hostname, { ...options, all: true }, (error, addresses) => {
            if (error) return callback(error, '', 4);
            const list = addresses as unknown as LookupAddress[];
            const ok = list.filter((a) => isPublicAddress(a.address));
            if (ok.length === 0 || ok.length !== list.length) {
              return callback(new ClientError(`${hostname} isn't a public address.`), '', 4);
            }
            if ((options as { all?: boolean }).all) {
              (callback as unknown as (e: null, a: LookupAddress[]) => void)(null, ok);
            } else callback(null, ok[0]!.address, ok[0]!.family);
          });
        },
      },
      (res) => {
        if (res.statusCode !== 200) {
          res.resume();
          return reject(new ClientError(`The client's metadata answered ${res.statusCode}.`));
        }
        const chunks: Buffer[] = [];
        let size = 0;
        res.on('data', (chunk: Buffer) => {
          size += chunk.length;
          if (size > METADATA_MAX_BYTES) {
            req.destroy(new ClientError("The client's metadata is too large."));
            return;
          }
          chunks.push(chunk);
        });
        res.on('end', () => {
          try {
            resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
          } catch {
            reject(new ClientError("The client's metadata isn't JSON."));
          }
        });
        res.on('error', reject);
      },
    );
    req.on('timeout', () => req.destroy(new ClientError("The client's metadata took too long.")));
    req.on('error', reject);
    req.end();
  });

const text = (value: unknown, max: number): string | null =>
  typeof value === 'string' && value.trim() && value.length <= max ? value.trim() : null;

/**
 * The client a request names: registered here, or its metadata document (fetched, checked
 * and kept for an hour). Throws `ClientError` with a reason for anything unusable.
 */
export async function resolveClient(
  store: PgStore,
  clientId: string,
  fetchMetadata: MetadataFetcher = fetchMetadataDocument,
): Promise<OAuthClient> {
  const known = await store.agents.client(clientId);
  if (
    known &&
    (known.kind === 'registered' || Date.now() - (known.fetchedAt ?? 0) < METADATA_TTL_MS)
  ) {
    return known;
  }
  if (!isMetadataClientId(clientId)) throw new ClientError('Unknown client.');
  let document: unknown;
  try {
    document = await fetchMetadata(clientId);
  } catch (error) {
    // A document read before still serves while its host is down.
    if (known) return known;
    throw error instanceof ClientError
      ? error
      : new ClientError("The client's metadata couldn't be read.");
  }
  const doc = (document ?? {}) as Record<string, unknown>;
  if (doc.client_id !== clientId) {
    throw new ClientError("The client's metadata names another client id.");
  }
  const name = text(doc.client_name, 100);
  const redirects = doc.redirect_uris;
  if (!name) throw new ClientError("The client's metadata has no client_name.");
  if (
    !Array.isArray(redirects) ||
    redirects.length === 0 ||
    redirects.length > 20 ||
    !redirects.every(validRedirectUri)
  ) {
    throw new ClientError("The client's metadata has no usable redirect_uris.");
  }
  const uri = text(doc.client_uri, 500);
  const client = {
    id: clientId,
    name,
    uri: uri && /^https:\/\//.test(uri) ? uri : null,
    redirectUris: redirects as string[],
  };
  await store.agents.putMetadataClient(client);
  return { ...client, kind: 'metadata', fetchedAt: Date.now() };
}
