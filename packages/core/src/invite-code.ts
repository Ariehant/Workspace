/**
 * Invite codes for joining a server over SSH (teammates over SSH): the text an admin sends,
 * which the teammate's desktop app reads. `wsinv1:` and base64url JSON with:
 *
 * - `host`, `port`: the server's SSH gateway, as teammates reach it;
 * - `fp`: the gateway's host key fingerprint (`SHA256:…`), checked before anything is sent;
 * - `t`: the invite's token (the one-time SSH password, then the sign-up's invite);
 * - `e`: the email the invite is for; `w`: the workspace's name; `o`: its owner's name (absent
 *   in older codes); `r`: the role, to show;
 * - `v`, when the server is reached through a VPS of its owner's (the relay): the VPS's SSH
 *   address (`h`, `p`), user (`u`), host key fingerprint (`fp`), the port on it that leads to the
 *   gateway (`r`), and the join key (`k`: the body of an OpenSSH private key) that may only open
 *   that port there. Then `host` and `port` may be empty: teammates go through the relay.
 *
 * It is a secret like a password, and works until the invite is used, revoked or expires.
 */

/** A VPS that relays to the server's gateway (its owner set it up; see docs/self-hosting.md). */
export interface InviteRelay {
  host: string;
  port: number;
  user: string;
  /** The VPS's host key (`SHA256:…`). */
  fingerprint: string;
  /** The port on the VPS's loopback that leads to the gateway. */
  remotePort: number;
  /** The join key: an OpenSSH private key allowed only to open `127.0.0.1:remotePort` there. */
  key: string;
}

export interface InviteCode {
  /** The gateway's own address ('' and 0 when it's reached only through `relay`). */
  host: string;
  port: number;
  fingerprint: string;
  token: string;
  email: string;
  workspace: string;
  /** Whose workspace it is (the owner's name), when the code says. */
  owner?: string | null;
  role: string;
  relay?: InviteRelay;
}

const KEY_BEGIN = '-----BEGIN OPENSSH PRIVATE KEY-----';
const KEY_END = '-----END OPENSSH PRIVATE KEY-----';

/** An OpenSSH private key's base64 body, without its armour or line breaks. */
export function keyBody(pem: string): string {
  return pem.replace(KEY_BEGIN, '').replace(KEY_END, '').replace(/\s+/g, '');
}

/** The OpenSSH private key for a body (`keyBody` undone). */
export function keyFromBody(body: string): string {
  return `${KEY_BEGIN}\n${body.match(/.{1,70}/g)!.join('\n')}\n${KEY_END}\n`;
}

const PREFIX = 'wsinv1:';

function toBase64Url(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let binary = '';
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function fromBase64Url(text: string): string {
  const binary = atob(text.replace(/-/g, '+').replace(/_/g, '/'));
  return new TextDecoder().decode(Uint8Array.from(binary, (c) => c.charCodeAt(0)));
}

export function encodeInviteCode(code: InviteCode): string {
  return (
    PREFIX +
    toBase64Url(
      JSON.stringify({
        host: code.host,
        port: code.port,
        fp: code.fingerprint,
        t: code.token,
        e: code.email,
        w: code.workspace,
        ...(code.owner && { o: code.owner }),
        r: code.role,
        ...(code.relay && {
          v: {
            h: code.relay.host,
            p: code.relay.port,
            u: code.relay.user,
            fp: code.relay.fingerprint,
            r: code.relay.remotePort,
            k: keyBody(code.relay.key),
          },
        }),
      }),
    )
  );
}

const HOST = /^[A-Za-z0-9._:[\]-]{1,253}$/;

/** Read a code (spaces and line breaks around or inside it are ignored); null if it isn't one. */
export function decodeInviteCode(text: string): InviteCode | null {
  const compact = text.replace(/\s+/g, '');
  if (!compact.startsWith(PREFIX) || compact.length > 4096) return null;
  let data: Record<string, unknown>;
  try {
    data = JSON.parse(fromBase64Url(compact.slice(PREFIX.length))) as Record<string, unknown>;
  } catch {
    return null;
  }
  const { host, port, fp, t, e, w, o, r, v } = data;
  const relay = v === undefined ? undefined : readRelay(v);
  if (relay === null) return null;
  if (!(relay && host === '' && port === 0)) {
    if (!isHost(host) || !isPort(port)) return null;
  }
  if (typeof fp !== 'string' || !FINGERPRINT.test(fp)) return null;
  if (typeof t !== 'string' || !/^[\w-]{16,200}$/.test(t)) return null;
  if (typeof e !== 'string' || !e.includes('@') || e.length > 320) return null;
  return {
    host,
    port,
    fingerprint: fp,
    token: t,
    email: e,
    workspace: typeof w === 'string' ? w.slice(0, 200) : '',
    owner: typeof o === 'string' && o ? o.slice(0, 200) : null,
    role: typeof r === 'string' ? r.slice(0, 40) : '',
    ...(relay && { relay }),
  };
}

const FINGERPRINT = /^SHA256:[A-Za-z0-9+/]{43}$/;
const isHost = (v: unknown): v is string =>
  typeof v === 'string' && HOST.test(v) && !v.startsWith('-');
const isPort = (v: unknown): v is number =>
  typeof v === 'number' && Number.isInteger(v) && v >= 1 && v <= 65535;

/** The relay's fields, or null when one is wrong. */
function readRelay(v: unknown): InviteRelay | null {
  if (!v || typeof v !== 'object') return null;
  const { h, p, u, fp, r, k } = v as Record<string, unknown>;
  if (!isHost(h) || !isPort(p) || !isPort(r)) return null;
  if (typeof u !== 'string' || !/^[A-Za-z0-9_][A-Za-z0-9._-]{0,63}$/.test(u)) return null;
  if (typeof fp !== 'string' || !FINGERPRINT.test(fp)) return null;
  if (typeof k !== 'string' || !/^[A-Za-z0-9+/]{40,3000}={0,2}$/.test(k)) return null;
  return { host: h, port: p, user: u, fingerprint: fp, remotePort: r, key: keyFromBody(k) };
}
