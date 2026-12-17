import { MailError, type MailAddress } from './types';

const EMAIL = /^[^\s@<>(),;:"[\]\\]+@[^\s@<>(),;:"[\]\\]+\.[^\s@<>(),;:"[\]\\]+$/;

/** A plain address check: something@domain.tld, nothing that could break a header. */
export const isEmail = (value: string): boolean => EMAIL.test(value) && value.length <= 254;

/** No line breaks in a header value: they would start a new header. */
const oneLine = (value: string): string => value.replace(/[\r\n\0]+/g, ' ').trim();

/**
 * Parse an address list such as `"Doe, Jane" <jane@example.com>, bob@example.com`. Commas inside
 * quotes or angle brackets don't split.
 */
export function parseAddresses(header: string | null | undefined): MailAddress[] {
  if (!header) return [];
  const parts: string[] = [];
  let current = '';
  let quoted = false;
  let angle = false;
  for (const ch of header) {
    if (ch === '"' && !angle) quoted = !quoted;
    else if (ch === '<' && !quoted) angle = true;
    else if (ch === '>' && !quoted) angle = false;
    if (ch === ',' && !quoted && !angle) {
      parts.push(current);
      current = '';
    } else current += ch;
  }
  parts.push(current);
  const out: MailAddress[] = [];
  for (const raw of parts) {
    const part = raw.trim();
    if (!part) continue;
    const m = /^(.*?)<([^>]*)>\s*$/.exec(part);
    if (m) {
      const name = m[1]!
        .trim()
        .replace(/^"(.*)"$/, '$1')
        .replace(/\\(.)/g, '$1');
      out.push({ name: decodeWords(name), email: m[2]!.trim() });
    } else out.push({ name: '', email: part.replace(/^"(.*)"$/, '$1') });
  }
  return out;
}

/** Encoded words in headers (`=?UTF-8?B?…?=`, `=?UTF-8?Q?…?=`), which Gmail mostly decodes already. */
export function decodeWords(value: string): string {
  return value.replace(
    /=\?([^?]+)\?([bBqQ])\?([^?]*)\?=/g,
    (all, charset: string, kind: string, text: string) => {
      try {
        const bytes =
          kind.toUpperCase() === 'B'
            ? fromBase64(text)
            : Uint8Array.from(
                text
                  .replace(/_/g, ' ')
                  .replace(/=([0-9A-Fa-f]{2})/g, (_, h: string) =>
                    String.fromCharCode(parseInt(h, 16)),
                  ),
                (c) => c.charCodeAt(0),
              );
        return new TextDecoder(charset).decode(bytes);
      } catch {
        return all;
      }
    },
  );
}

/** `Name <email>` for a header, the name encoded when it isn't plain ASCII. */
export function formatAddress(address: MailAddress): string {
  const email = oneLine(address.email);
  if (!isEmail(email)) throw new MailError(`“${email}” isn't an email address`, 400);
  const name = oneLine(address.name);
  if (!name) return email;
  return `${encodeHeader(name.includes('"') || /[,;<>@()]/.test(name) ? `"${name.replace(/(["\\])/g, '\\$1')}"` : name)} <${email}>`;
}

/** A header value, as an encoded word if it has anything beyond printable ASCII. */
export function encodeHeader(value: string): string {
  const line = oneLine(value);
  if (/^[\x20-\x7e]*$/.test(line)) return line;
  return `=?UTF-8?B?${toBase64(new TextEncoder().encode(line))}?=`;
}

export function toBase64(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000)
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
}

export function fromBase64(text: string): Uint8Array {
  const normal = text.replace(/-/g, '+').replace(/_/g, '/').replace(/\s+/g, '');
  const padded = normal + '='.repeat((4 - (normal.length % 4)) % 4);
  return Uint8Array.from(atob(padded), (c) => c.charCodeAt(0));
}

export const toBase64Url = (bytes: Uint8Array): string =>
  toBase64(bytes).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

/** A base64url body part, as text. */
export const decodeBody = (data: string): string => new TextDecoder().decode(fromBase64(data));

const ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
};

/** Entities in a snippet (Gmail sends `&#39;`, `&amp;`). */
export const decodeEntities = (text: string): string =>
  text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (all, code: string) => {
    if (code[0] === '#') {
      const n =
        code[1] === 'x' || code[1] === 'X'
          ? parseInt(code.slice(2), 16)
          : parseInt(code.slice(1), 10);
      return Number.isFinite(n) && n > 0 && n < 0x110000 ? String.fromCodePoint(n) : all;
    }
    return ENTITIES[code.toLowerCase()] ?? all;
  });

/** `Re: subject`, once. */
export const replySubject = (subject: string): string =>
  /^re:/i.test(subject.trim()) ? subject.trim() : `Re: ${subject.trim()}`;

/** The same person, whatever the case of their address. */
export const sameEmail = (a: string, b: string): boolean =>
  a.trim().toLowerCase() === b.trim().toLowerCase();

/** Addresses, each once, leaving out `except`. */
export function distinct(addresses: MailAddress[], except: string[] = []): MailAddress[] {
  const seen = new Set(except.map((e) => e.toLowerCase()));
  const out: MailAddress[] = [];
  for (const a of addresses) {
    const key = a.email.toLowerCase();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(a);
  }
  return out;
}

/** An RFC 5322 plain-text message, for Gmail's `raw`. */
export function rfc822(message: {
  to: MailAddress[];
  cc?: MailAddress[];
  subject: string;
  text: string;
  inReplyTo?: string | null;
  references?: string | null;
}): string {
  if (message.to.length === 0) throw new MailError('Add someone to send it to', 400);
  const headers = [
    `To: ${message.to.map(formatAddress).join(', ')}`,
    ...(message.cc?.length ? [`Cc: ${message.cc.map(formatAddress).join(', ')}`] : []),
    `Subject: ${encodeHeader(message.subject)}`,
    ...(message.inReplyTo ? [`In-Reply-To: ${oneLine(message.inReplyTo)}`] : []),
    ...(message.references ? [`References: ${oneLine(message.references)}`] : []),
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset=UTF-8',
    'Content-Transfer-Encoding: base64',
  ];
  const body = toBase64(new TextEncoder().encode(message.text.replace(/\r?\n/g, '\r\n')))
    .replace(/.{76}/g, '$&\r\n')
    .replace(/\r\n$/, '');
  return `${headers.join('\r\n')}\r\n\r\n${body}\r\n`;
}
