import { jsonClient, mapLimit } from './http';
import {
  decodeBody,
  decodeEntities,
  distinct,
  parseAddresses,
  replySubject,
  rfc822,
  sameEmail,
  toBase64Url,
} from './mime';
import type {
  MailAddress,
  MailApi,
  MailApiOptions,
  MailLabel,
  MailMessage,
  MailThread,
  MailThreadSummary,
} from './types';

export const GMAIL_API = 'https://gmail.googleapis.com/gmail/v1/users/me';

interface Header {
  name: string;
  value: string;
}
interface Part {
  mimeType?: string;
  filename?: string;
  headers?: Header[];
  body?: { data?: string; attachmentId?: string };
  parts?: Part[];
}
interface GmailMessage {
  id: string;
  threadId: string;
  labelIds?: string[];
  snippet?: string;
  internalDate?: string;
  payload?: Part;
}
interface GmailThread {
  id: string;
  snippet?: string;
  messages?: GmailMessage[];
}

const header = (m: GmailMessage, name: string): string =>
  m.payload?.headers?.find((h) => h.name.toLowerCase() === name.toLowerCase())?.value ?? '';

const dateOf = (m: GmailMessage): string =>
  new Date(
    m.internalDate ? Number(m.internalDate) : Date.parse(header(m, 'Date')) || 0,
  ).toISOString();

/** The first text/plain and text/html bodies, leaving attachments out. */
function bodies(part: Part | undefined, found: { text: string | null; html: string | null }) {
  if (!part) return found;
  const attachment = Boolean(part.filename) || Boolean(part.body?.attachmentId);
  if (!attachment && part.body?.data) {
    if (part.mimeType === 'text/plain' && found.text === null)
      found.text = decodeBody(part.body.data);
    else if (part.mimeType === 'text/html' && found.html === null)
      found.html = decodeBody(part.body.data);
  }
  for (const child of part.parts ?? []) bodies(child, found);
  return found;
}

function message(m: GmailMessage): MailMessage {
  const { text, html } = bodies(m.payload, { text: null, html: null });
  return {
    id: m.id,
    from: parseAddresses(header(m, 'From'))[0] ?? { name: '', email: '' },
    to: parseAddresses(header(m, 'To')),
    cc: parseAddresses(header(m, 'Cc')),
    date: dateOf(m),
    subject: header(m, 'Subject'),
    html,
    text: text ?? (html ? null : decodeEntities(m.snippet ?? '')),
    unread: m.labelIds?.includes('UNREAD') ?? false,
  };
}

function summary(t: GmailThread): MailThreadSummary {
  const messages = t.messages ?? [];
  const last = messages[messages.length - 1];
  return {
    id: t.id,
    subject: messages[0] ? header(messages[0], 'Subject') : '',
    snippet: decodeEntities(last?.snippet ?? t.snippet ?? ''),
    from: distinct(
      messages
        .map((m) => parseAddresses(header(m, 'From'))[0]!)
        .filter(Boolean)
        .reverse(),
    ),
    date: last ? dateOf(last) : new Date(0).toISOString(),
    unread: messages.some((m) => m.labelIds?.includes('UNREAD')),
    count: messages.length,
  };
}

/** Gmail through the Gmail API (scope gmail.modify: read, label and send). */
/** The system labels worth browsing, in this order (categories, spam, trash, drafts are left out). */
const GMAIL_SYSTEM = ['INBOX', 'STARRED', 'IMPORTANT', 'SENT'];
const GMAIL_NAMES: Record<string, string> = {
  INBOX: 'Inbox',
  STARRED: 'Starred',
  IMPORTANT: 'Important',
  SENT: 'Sent',
};

export function gmail(options: MailApiOptions): MailApi {
  const { request } = jsonClient(options, GMAIL_API);
  let me: MailAddress | null = null;

  const api: MailApi = {
    async profile() {
      if (!me) {
        const p = await request<{ emailAddress: string }>('GET', '/profile');
        me = { name: '', email: p.emailAddress };
      }
      return me;
    },

    async threads({ cursor, query, limit = 25, label } = {}) {
      const params = new URLSearchParams({
        labelIds: label || 'INBOX',
        maxResults: String(Math.min(limit, 50)),
      });
      if (cursor) params.set('pageToken', cursor);
      if (query?.trim()) params.set('q', query.trim());
      const list = await request<{ threads?: { id: string }[]; nextPageToken?: string }>(
        'GET',
        `/threads?${params}`,
      );
      const meta = new URLSearchParams({ format: 'metadata' });
      for (const h of ['Subject', 'From', 'Date']) meta.append('metadataHeaders', h);
      const threads = await mapLimit(list.threads ?? [], 5, (t) =>
        request<GmailThread>('GET', `/threads/${encodeURIComponent(t.id)}?${meta}`),
      );
      return { threads: threads.map(summary), next: list.nextPageToken ?? null };
    },

    async labels() {
      const { labels = [] } = await request<{
        labels?: { id: string; name: string; type?: string }[];
      }>('GET', '/labels');
      const system = labels
        .filter((l) => l.type === 'system' && GMAIL_SYSTEM.includes(l.id))
        .sort((a, b) => GMAIL_SYSTEM.indexOf(a.id) - GMAIL_SYSTEM.indexOf(b.id))
        .map((l): MailLabel => ({ id: l.id, name: GMAIL_NAMES[l.id] ?? l.name, kind: 'system' }));
      const own = labels
        .filter((l) => l.type !== 'system')
        .sort((a, b) => a.name.localeCompare(b.name))
        .map((l): MailLabel => ({ id: l.id, name: l.name, kind: 'user' }));
      return [...system, ...own];
    },

    async thread(id) {
      const t = await request<GmailThread>('GET', `/threads/${encodeURIComponent(id)}?format=full`);
      const messages = (t.messages ?? []).map(message);
      return { id: t.id, subject: messages[0]?.subject ?? '', messages } satisfies MailThread;
    },

    async send(m) {
      const raw = rfc822(m);
      await request('POST', '/messages/send', { raw: toBase64Url(new TextEncoder().encode(raw)) });
    },

    async reply(threadId, { text, all }) {
      const meta = new URLSearchParams({ format: 'metadata' });
      for (const h of ['Subject', 'From', 'To', 'Cc', 'Reply-To', 'Message-ID', 'References']) {
        meta.append('metadataHeaders', h);
      }
      const [t, self] = await Promise.all([
        request<GmailThread>('GET', `/threads/${encodeURIComponent(threadId)}?${meta}`),
        api.profile(),
      ]);
      const messages = t.messages ?? [];
      const last = messages[messages.length - 1];
      if (!last) throw new Error('The thread has no messages');
      const from = parseAddresses(header(last, 'From'))[0];
      const mine = from ? sameEmail(from.email, self.email) : false;
      // Replying to your own last message goes to the people it went to.
      const primary = mine
        ? parseAddresses(header(last, 'To'))
        : parseAddresses(header(last, 'Reply-To') || header(last, 'From'));
      const to = distinct(
        all ? [...primary, ...(mine ? [] : parseAddresses(header(last, 'To')))] : primary,
        [self.email],
      );
      const cc = all
        ? distinct(parseAddresses(header(last, 'Cc')), [self.email, ...to.map((a) => a.email)])
        : [];
      const id = header(last, 'Message-ID');
      const raw = rfc822({
        to: to.length ? to : primary,
        cc,
        subject: replySubject(header(messages[0]!, 'Subject')),
        text,
        inReplyTo: id || null,
        references: [header(last, 'References'), id].filter(Boolean).join(' ') || null,
      });
      await request('POST', '/messages/send', {
        raw: toBase64Url(new TextEncoder().encode(raw)),
        threadId,
      });
    },

    async archive(threadId) {
      await request('POST', `/threads/${encodeURIComponent(threadId)}/modify`, {
        removeLabelIds: ['INBOX'],
      });
    },

    async markRead(threadId, read) {
      await request(
        'POST',
        `/threads/${encodeURIComponent(threadId)}/modify`,
        read ? { removeLabelIds: ['UNREAD'] } : { addLabelIds: ['UNREAD'] },
      );
    },
  };
  return api;
}
