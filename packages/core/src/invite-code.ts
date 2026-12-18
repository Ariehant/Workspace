/**
 * Invite codes for joining a server over SSH (teammates over SSH): the text an admin sends,
 * which the teammate's desktop app reads. `wsinv1:` and base64url JSON with:
 *
 * - `host`, `port`: the server's SSH gateway, as teammates reach it;
 * - `fp`: the gateway's host key fingerprint (`SHA256:…`), checked before anything is sent;
 * - `t`: the invite's token (the one-time SSH password, then the sign-up's invite);
 * - `e`: the email the invite is for; `w`: the workspace's name; `r`: the role, to show.
 *
 * It is a secret like a password, and works until the invite is used, revoked or expires.
 */

export interface InviteCode {
  host: string;
  port: number;
  fingerprint: string;
  token: string;
  email: string;
  workspace: string;
  role: string;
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
        r: code.role,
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
  const { host, port, fp, t, e, w, r } = data;
  if (typeof host !== 'string' || !HOST.test(host) || host.startsWith('-')) return null;
  if (typeof port !== 'number' || !Number.isInteger(port) || port < 1 || port > 65535) return null;
  if (typeof fp !== 'string' || !/^SHA256:[A-Za-z0-9+/]{43}$/.test(fp)) return null;
  if (typeof t !== 'string' || !/^[\w-]{16,200}$/.test(t)) return null;
  if (typeof e !== 'string' || !e.includes('@') || e.length > 320) return null;
  return {
    host,
    port,
    fingerprint: fp,
    token: t,
    email: e,
    workspace: typeof w === 'string' ? w.slice(0, 200) : '',
    role: typeof r === 'string' ? r.slice(0, 40) : '',
  };
}
