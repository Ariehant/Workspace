import { jsonClient, mapLimit } from './http';
import { distinct, formatAddress } from './mime';
import {
  MailError,
  type MailAddress,
  type MailApi,
  type MailApiOptions,
  type MailLabel,
  type MailMessage,
} from './types';

export const GRAPH_API = 'https://graph.microsoft.com/v1.0';

interface Recipient {
  emailAddress?: { name?: string; address?: string };
}
interface GraphMessage {
  id: string;
  conversationId: string;
  subject?: string | null;
  bodyPreview?: string;
  from?: Recipient;
  toRecipients?: Recipient[];
  ccRecipients?: Recipient[];
  receivedDateTime?: string;
  isRead?: boolean;
  body?: { contentType?: string; content?: string };
}
interface Page<T> {
  value: T[];
  '@odata.nextLink'?: string;
}

const address = (r: Recipient | undefined): MailAddress => ({
  name: r?.emailAddress?.name ?? '',
  email: r?.emailAddress?.address ?? '',
});
const recipients = (list: MailAddress[] | undefined) =>
  (list ?? []).map((a) => {
    formatAddress(a); // throws on a bad address
    return { emailAddress: { address: a.email.trim(), ...(a.name ? { name: a.name } : {}) } };
  });

/** OData string literal: quotes doubled. */
const literal = (value: string) => `'${value.replace(/'/g, "''")}'`;

/** Well-known folders: browsed (in this order) and left out. */
const SHOWN = ['inbox', 'sentitems', 'archive'];
const HIDDEN = ['deleteditems', 'junkemail', 'drafts', 'outbox'];

const LIST_FIELDS = 'id,conversationId,subject,bodyPreview,from,receivedDateTime,isRead';
const FULL_FIELDS = `${LIST_FIELDS},toRecipients,ccRecipients,body`;

/**
 * Outlook.com and Microsoft 365 mail through Microsoft Graph (Mail.ReadWrite, Mail.Send).
 * Graph lists messages, so the inbox is grouped into conversations here.
 */
export function outlook(options: MailApiOptions): MailApi {
  const { request } = jsonClient(options, GRAPH_API);
  let me: MailAddress | null = null;

  const conversation = async (id: string, fields: string, folder = '') => {
    const params = new URLSearchParams({
      $filter: `conversationId eq ${literal(id)}`,
      $select: fields,
      $top: '100',
    });
    const page = await request<Page<GraphMessage>>('GET', `/me${folder}/messages?${params}`);
    return page.value.sort((a, b) =>
      (a.receivedDateTime ?? '').localeCompare(b.receivedDateTime ?? ''),
    );
  };

  const api: MailApi = {
    async profile() {
      if (!me) {
        const p = await request<{
          displayName?: string;
          mail?: string | null;
          userPrincipalName?: string;
        }>('GET', '/me?$select=displayName,mail,userPrincipalName');
        me = { name: p.displayName ?? '', email: p.mail || p.userPrincipalName || '' };
      }
      return me;
    },

    async threads({ cursor, query, limit = 25, label } = {}) {
      let path: string;
      if (cursor) path = cursor;
      else {
        const params = new URLSearchParams({
          $select: LIST_FIELDS,
          $top: String(Math.min(limit * 2, 100)),
        });
        // $search can't be combined with $orderby; Graph sorts search results by date itself.
        if (query?.trim()) params.set('$search', `"${query.trim().replace(/"/g, '')}"`);
        else params.set('$orderby', 'receivedDateTime desc');
        const folder = label ? encodeURIComponent(label) : 'inbox';
        path = `/me/mailFolders/${folder}/messages?${params}`;
      }
      const page = await request<Page<GraphMessage>>('GET', path);
      const groups = new Map<string, GraphMessage[]>();
      for (const m of page.value) {
        const list = groups.get(m.conversationId) ?? [];
        list.push(m);
        groups.set(m.conversationId, list);
      }
      const threads = [...groups.entries()].map(([id, messages]) => {
        const newest = messages[0]!; // the page is newest first
        return {
          id,
          subject: newest.subject ?? '',
          snippet: newest.bodyPreview ?? '',
          from: distinct(messages.map((m) => address(m.from))),
          date: newest.receivedDateTime ?? new Date(0).toISOString(),
          unread: messages.some((m) => m.isRead === false),
          count: messages.length,
        };
      });
      return { threads, next: page['@odata.nextLink'] ?? null };
    },

    async labels() {
      // Graph v1.0 doesn't say which folder is which, so the well-known ones are looked up by name.
      const lookups = await Promise.allSettled(
        [...SHOWN, ...HIDDEN].map((name) =>
          request<{ id: string; displayName?: string }>(
            'GET',
            `/me/mailFolders/${name}?$select=id,displayName`,
          ).then((f) => ({ name, ...f })),
        ),
      );
      const known = lookups.flatMap((r) => (r.status === 'fulfilled' ? [r.value] : []));
      const page = await request<Page<{ id: string; displayName?: string; isHidden?: boolean }>>(
        'GET',
        '/me/mailFolders?$top=100&$select=id,displayName,isHidden',
      );
      const system = known
        .filter((f) => SHOWN.includes(f.name))
        .map((f): MailLabel => ({ id: f.name, name: f.displayName || f.name, kind: 'system' }));
      const skip = new Set(known.map((f) => f.id));
      const own = page.value
        .filter((f) => !f.isHidden && !skip.has(f.id))
        .map((f): MailLabel => ({ id: f.id, name: f.displayName ?? '', kind: 'user' }))
        .sort((x, y) => x.name.localeCompare(y.name));
      return [...system, ...own];
    },

    async thread(id) {
      const messages = (await conversation(id, FULL_FIELDS)).map((m): MailMessage => ({
        id: m.id,
        from: address(m.from),
        to: (m.toRecipients ?? []).map(address),
        cc: (m.ccRecipients ?? []).map(address),
        date: m.receivedDateTime ?? new Date(0).toISOString(),
        subject: m.subject ?? '',
        html: m.body?.contentType?.toLowerCase() === 'html' ? (m.body.content ?? '') : null,
        text:
          m.body?.contentType?.toLowerCase() === 'html'
            ? null
            : (m.body?.content ?? m.bodyPreview ?? ''),
        unread: m.isRead === false,
      }));
      if (messages.length === 0) throw new MailError('That conversation is gone', 404);
      return { id, subject: messages[0]!.subject, messages };
    },

    async send(m) {
      if (m.to.length === 0) throw new MailError('Add someone to send it to', 400);
      await request('POST', '/me/sendMail', {
        message: {
          subject: m.subject.replace(/[\r\n]+/g, ' '),
          body: { contentType: 'Text', content: m.text },
          toRecipients: recipients(m.to),
          ccRecipients: recipients(m.cc),
        },
        saveToSentItems: true,
      });
    },

    async reply(threadId, { text, all }) {
      const messages = await conversation(threadId, 'id,receivedDateTime,from');
      const last = messages[messages.length - 1];
      if (!last) throw new MailError('That conversation is gone', 404);
      await request(
        'POST',
        `/me/messages/${encodeURIComponent(last.id)}/${all ? 'replyAll' : 'reply'}`,
        {
          comment: text,
        },
      );
    },

    async archive(threadId) {
      const inInbox = await conversation(threadId, 'id', '/mailFolders/inbox');
      await mapLimit(inInbox, 4, (m) =>
        request('POST', `/me/messages/${encodeURIComponent(m.id)}/move`, {
          destinationId: 'archive',
        }),
      );
    },

    async markRead(threadId, read) {
      const messages = await conversation(threadId, 'id,isRead,receivedDateTime');
      // Unread marks only the latest message, as Outlook itself does.
      const targets = read ? messages.filter((m) => m.isRead === false) : messages.slice(-1);
      await mapLimit(targets, 4, (m) =>
        request('PATCH', `/me/messages/${encodeURIComponent(m.id)}`, { isRead: read }),
      );
    },
  };
  return api;
}
