import { describe, expect, it } from 'vitest';
import { gmail } from './gmail';
import { outlook } from './outlook';
import { authorizationUrl, exchangeCode, refreshTokens } from './oauth';
import { decodeBody, parseAddresses, rfc822, toBase64Url } from './mime';
import { mergeThreads } from './merge';

interface Call {
  method: string;
  url: URL;
  body: unknown;
  auth: string | null;
}

/** A fetch that answers from `routes` (`METHOD path` → JSON) and records each call. */
function fakeFetch(routes: Record<string, unknown | ((call: Call) => unknown)>) {
  const calls: Call[] = [];
  const fn = (async (input: string | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    const raw = init?.body;
    const body =
      typeof raw === 'string'
        ? (JSON.parse(raw) as unknown)
        : raw instanceof URLSearchParams
          ? raw
          : null;
    const call = {
      method: init?.method ?? 'GET',
      url,
      body,
      auth: new Headers(init?.headers).get('authorization'),
    };
    calls.push(call);
    const key = `${call.method} ${url.pathname}`;
    const route = routes[key];
    if (route === undefined)
      return new Response(JSON.stringify({ error: { message: `no ${key}` } }), { status: 404 });
    const value = typeof route === 'function' ? (route as (c: Call) => unknown)(call) : route;
    return new Response(value === null ? '' : JSON.stringify(value), { status: 200 });
  }) as typeof fetch;
  return { fn, calls };
}

const b64 = (text: string) => toBase64Url(new TextEncoder().encode(text));
const headers = (h: Record<string, string>) =>
  Object.entries(h).map(([name, value]) => ({ name, value }));

describe('addresses and MIME', () => {
  it('parses quoted names with commas and encoded words', () => {
    expect(
      parseAddresses(
        '"Doe, Jane" <jane@example.com>, bob@example.com, =?UTF-8?B?UmF2aQ==?= <r@x.io>',
      ),
    ).toEqual([
      { name: 'Doe, Jane', email: 'jane@example.com' },
      { name: '', email: 'bob@example.com' },
      { name: 'Ravi', email: 'r@x.io' },
    ]);
  });

  it('builds a plain-text message and refuses header injection', () => {
    const raw = rfc822({
      to: [{ name: 'Jäne', email: 'jane@example.com' }],
      subject: 'Hi\r\nBcc: evil@example.com',
      text: 'Line one\nnamaste 🙏',
      inReplyTo: '<a@b>',
    });
    expect(raw).toContain('To: =?UTF-8?B?');
    expect(raw).toContain('Subject: Hi Bcc: evil@example.com\r\n');
    expect(raw).not.toMatch(/^Bcc:/m);
    expect(raw).toContain('In-Reply-To: <a@b>');
    const body = raw.split('\r\n\r\n')[1]!;
    expect(decodeBody(body.replace(/\r\n/g, ''))).toBe('Line one\r\nnamaste 🙏');
    expect(() =>
      rfc822({ to: [{ name: '', email: 'not an address' }], subject: '', text: '' }),
    ).toThrow(/isn't an email address/);
  });
});

describe('Gmail', () => {
  const thread = {
    id: 't1',
    messages: [
      {
        id: 'm1',
        threadId: 't1',
        labelIds: ['INBOX'],
        internalDate: String(Date.parse('2026-12-01T10:00:00Z')),
        snippet: 'Hello &amp; welcome',
        payload: {
          mimeType: 'multipart/alternative',
          headers: headers({
            Subject: 'Plans',
            From: 'Asha <asha@example.com>',
            To: 'me@gmail.com',
            'Message-ID': '<m1@example.com>',
          }),
          parts: [
            { mimeType: 'text/plain', body: { data: b64('Hello & welcome') } },
            { mimeType: 'text/html', body: { data: b64('<p>Hello &amp; welcome</p>') } },
            { mimeType: 'application/pdf', filename: 'a.pdf', body: { attachmentId: 'x' } },
          ],
        },
      },
      {
        id: 'm2',
        threadId: 't1',
        labelIds: ['INBOX', 'UNREAD'],
        internalDate: String(Date.parse('2026-12-02T10:00:00Z')),
        snippet: 'Sounds good',
        payload: {
          mimeType: 'text/plain',
          headers: headers({
            Subject: 'Re: Plans',
            From: 'Bo <bo@example.com>',
            To: 'me@gmail.com, asha@example.com',
            Cc: 'cy@example.com',
            'Message-ID': '<m2@example.com>',
            References: '<m1@example.com>',
          }),
          body: { data: b64('Sounds good') },
        },
      },
    ],
  };

  const api = (routes: Parameters<typeof fakeFetch>[0]) => {
    const f = fakeFetch({
      'GET /gmail/v1/users/me/profile': { emailAddress: 'me@gmail.com' },
      ...routes,
    });
    return { f, mail: gmail({ token: async () => 'tok', fetch: f.fn }) };
  };

  it('lists the inbox as threads', async () => {
    const { f, mail } = api({
      'GET /gmail/v1/users/me/threads': { threads: [{ id: 't1' }], nextPageToken: 'p2' },
      'GET /gmail/v1/users/me/threads/t1': thread,
    });
    const page = await mail.threads({ query: 'plans' });
    expect(page.next).toBe('p2');
    expect(page.threads).toEqual([
      {
        id: 't1',
        subject: 'Plans',
        snippet: 'Sounds good',
        from: [
          { name: 'Bo', email: 'bo@example.com' },
          { name: 'Asha', email: 'asha@example.com' },
        ],
        date: '2026-12-02T10:00:00.000Z',
        unread: true,
        count: 2,
      },
    ]);
    expect(f.calls[0]!.url.searchParams.get('labelIds')).toBe('INBOX');
    expect(f.calls[0]!.url.searchParams.get('q')).toBe('plans');
    expect(f.calls[0]!.auth).toBe('Bearer tok');
  });

  it('lists labels worth browsing and threads in one', async () => {
    const { f, mail } = api({
      'GET /gmail/v1/users/me/labels': {
        labels: [
          { id: 'SENT', name: 'SENT', type: 'system' },
          { id: 'CATEGORY_SOCIAL', name: 'CATEGORY_SOCIAL', type: 'system' },
          { id: 'Label_2', name: 'Robots', type: 'user' },
          { id: 'INBOX', name: 'INBOX', type: 'system' },
          { id: 'SPAM', name: 'SPAM', type: 'system' },
          { id: 'Label_1', name: 'Drones', type: 'user' },
        ],
      },
      'GET /gmail/v1/users/me/threads': { threads: [] },
    });
    expect(await mail.labels()).toEqual([
      { id: 'INBOX', name: 'Inbox', kind: 'system' },
      { id: 'SENT', name: 'Sent', kind: 'system' },
      { id: 'Label_1', name: 'Drones', kind: 'user' },
      { id: 'Label_2', name: 'Robots', kind: 'user' },
    ]);
    await mail.threads({ label: 'Label_1' });
    expect(f.calls.at(-1)!.url.searchParams.get('labelIds')).toBe('Label_1');
  });

  it('reads a thread with its bodies, leaving attachments out', async () => {
    const { mail } = api({ 'GET /gmail/v1/users/me/threads/t1': thread });
    const t = await mail.thread('t1');
    expect(t.subject).toBe('Plans');
    expect(t.messages[0]).toMatchObject({
      text: 'Hello & welcome',
      html: '<p>Hello &amp; welcome</p>',
    });
    expect(t.messages[1]).toMatchObject({ text: 'Sounds good', html: null, unread: true });
    expect(t.messages[1]!.cc).toEqual([{ name: '', email: 'cy@example.com' }]);
  });

  it('replies in the thread, to everyone when asked', async () => {
    let sent: { raw: string; threadId?: string } | null = null;
    const { mail } = api({
      'GET /gmail/v1/users/me/threads/t1': thread,
      'POST /gmail/v1/users/me/messages/send': (c: Call) => {
        sent = c.body as typeof sent;
        return { id: 'm3' };
      },
    });
    await mail.reply('t1', { text: 'See you', all: true });
    expect(sent!.threadId).toBe('t1');
    const raw = decodeBody(sent!.raw);
    expect(raw).toContain('To: Bo <bo@example.com>, asha@example.com\r\n');
    expect(raw).toContain('Cc: cy@example.com\r\n');
    expect(raw).toContain('Subject: Re: Plans\r\n');
    expect(raw).toContain('In-Reply-To: <m2@example.com>');
    expect(raw).toContain('References: <m1@example.com> <m2@example.com>');
    expect(raw).not.toContain('me@gmail.com');
  });

  it('archives and marks read with labels', async () => {
    const bodies: unknown[] = [];
    const { mail } = api({
      'POST /gmail/v1/users/me/threads/t1/modify': (c: Call) => (bodies.push(c.body), {}),
    });
    await mail.archive('t1');
    await mail.markRead('t1', true);
    await mail.markRead('t1', false);
    expect(bodies).toEqual([
      { removeLabelIds: ['INBOX'] },
      { removeLabelIds: ['UNREAD'] },
      { addLabelIds: ['UNREAD'] },
    ]);
  });

  it('passes on the API error', async () => {
    const f = fakeFetch({});
    const mail = gmail({ token: async () => 'tok', fetch: f.fn });
    await expect(mail.thread('nope')).rejects.toMatchObject({
      status: 404,
      message: 'no GET /gmail/v1/users/me/threads/nope',
    });
  });
});

describe('Outlook', () => {
  const inbox = {
    value: [
      {
        id: 'b',
        conversationId: 'c1',
        subject: 'RE: Budget',
        bodyPreview: 'Approved',
        from: { emailAddress: { name: 'Dev', address: 'dev@contoso.com' } },
        receivedDateTime: '2026-12-03T09:00:00Z',
        isRead: false,
      },
      {
        id: 'x',
        conversationId: 'c2',
        subject: 'Lunch?',
        bodyPreview: 'Friday',
        from: { emailAddress: { name: 'Eve', address: 'eve@contoso.com' } },
        receivedDateTime: '2026-12-02T09:00:00Z',
        isRead: true,
      },
      {
        id: 'a',
        conversationId: 'c1',
        subject: 'Budget',
        bodyPreview: 'Draft attached',
        from: { emailAddress: { name: 'Fay', address: 'fay@contoso.com' } },
        receivedDateTime: '2026-12-01T09:00:00Z',
        isRead: true,
      },
    ],
    '@odata.nextLink': 'https://graph.microsoft.com/v1.0/me/mailFolders/inbox/messages?$skip=50',
  };

  it('groups the inbox into conversations', async () => {
    const f = fakeFetch({ 'GET /v1.0/me/mailFolders/inbox/messages': inbox });
    const mail = outlook({ token: async () => 'tok', fetch: f.fn });
    const page = await mail.threads();
    expect(page.threads.map((t) => [t.id, t.subject, t.unread, t.count])).toEqual([
      ['c1', 'RE: Budget', true, 2],
      ['c2', 'Lunch?', false, 1],
    ]);
    expect(page.threads[0]!.from.map((a) => a.email)).toEqual([
      'dev@contoso.com',
      'fay@contoso.com',
    ]);
    expect(page.next).toContain('$skip=50');
    await mail.threads({ cursor: page.next });
    expect(f.calls[1]!.url.searchParams.get('$skip')).toBe('50');
  });

  it('lists folders (well-known ones by name, hidden ones left out) and threads in one', async () => {
    const wk = (id: string, displayName: string) => () => ({ id, displayName });
    const f = fakeFetch({
      'GET /v1.0/me/mailFolders/inbox': wk('F-in', 'Inbox'),
      'GET /v1.0/me/mailFolders/sentitems': wk('F-sent', 'Sent Items'),
      'GET /v1.0/me/mailFolders/deleteditems': wk('F-del', 'Deleted Items'),
      'GET /v1.0/me/mailFolders/junkemail': wk('F-junk', 'Junk Email'),
      'GET /v1.0/me/mailFolders': {
        value: [
          { id: 'F-in', displayName: 'Inbox' },
          { id: 'F-del', displayName: 'Deleted Items' },
          { id: 'F-junk', displayName: 'Junk Email' },
          { id: 'F-sent', displayName: 'Sent Items' },
          { id: 'F-x', displayName: 'Sync Issues', isHidden: true },
          { id: 'F-r', displayName: 'Robots' },
          { id: 'F-b', displayName: 'Budget' },
        ],
      },
      'GET /v1.0/me/mailFolders/F-r/messages': { value: [] },
    });
    const mail = outlook({ token: async () => 'tok', fetch: f.fn });
    // archive, drafts and outbox answer 404 here: they are simply not listed.
    expect(await mail.labels()).toEqual([
      { id: 'inbox', name: 'Inbox', kind: 'system' },
      { id: 'sentitems', name: 'Sent Items', kind: 'system' },
      { id: 'F-b', name: 'Budget', kind: 'user' },
      { id: 'F-r', name: 'Robots', kind: 'user' },
    ]);
    await mail.threads({ label: 'F-r' });
    expect(f.calls.at(-1)!.url.pathname).toBe('/v1.0/me/mailFolders/F-r/messages');
  });

  it('never follows a next link to another host (it would get the token)', async () => {
    const f = fakeFetch({});
    const mail = outlook({ token: async () => 'tok', fetch: f.fn });
    await expect(mail.threads({ cursor: 'https://evil.example/steal' })).rejects.toThrow(
      /another site/,
    );
    expect(f.calls).toHaveLength(0);
  });

  it('reads, replies, archives and marks read', async () => {
    const conversation = {
      value: [
        {
          id: 'b',
          conversationId: "c'1",
          subject: 'RE: Budget',
          receivedDateTime: '2026-12-03T09:00:00Z',
          isRead: false,
          from: { emailAddress: { name: 'Dev', address: 'dev@contoso.com' } },
          toRecipients: [{ emailAddress: { name: 'Me', address: 'me@outlook.com' } }],
          body: { contentType: 'html', content: '<b>Approved</b>' },
        },
        {
          id: 'a',
          conversationId: "c'1",
          subject: 'Budget',
          receivedDateTime: '2026-12-01T09:00:00Z',
          isRead: true,
          from: { emailAddress: { name: 'Fay', address: 'fay@contoso.com' } },
          body: { contentType: 'text', content: 'Draft attached' },
        },
      ],
    };
    const posted: [string, unknown][] = [];
    const f = fakeFetch({
      'GET /v1.0/me/messages': conversation,
      'GET /v1.0/me/mailFolders/inbox/messages': { value: [{ id: 'a' }, { id: 'b' }] },
      'POST /v1.0/me/messages/b/replyAll': (c: Call) => (
        posted.push([c.url.pathname, c.body]),
        null
      ),
      'POST /v1.0/me/messages/a/move': (c: Call) => (posted.push([c.url.pathname, c.body]), {}),
      'POST /v1.0/me/messages/b/move': (c: Call) => (posted.push([c.url.pathname, c.body]), {}),
      'PATCH /v1.0/me/messages/b': (c: Call) => (posted.push([c.url.pathname, c.body]), {}),
    });
    const mail = outlook({ token: async () => 'tok', fetch: f.fn });
    const t = await mail.thread("c'1");
    expect(t.messages.map((m) => m.id)).toEqual(['a', 'b']);
    expect(t.messages[1]).toMatchObject({ html: '<b>Approved</b>', text: null, unread: true });
    expect(f.calls[0]!.url.searchParams.get('$filter')).toBe("conversationId eq 'c''1'");

    await mail.reply("c'1", { text: 'Thanks', all: true });
    await mail.archive("c'1");
    await mail.markRead("c'1", true);
    expect(posted).toEqual([
      ['/v1.0/me/messages/b/replyAll', { comment: 'Thanks' }],
      ['/v1.0/me/messages/a/move', { destinationId: 'archive' }],
      ['/v1.0/me/messages/b/move', { destinationId: 'archive' }],
      ['/v1.0/me/messages/b', { isRead: true }],
    ]);
  });

  it('sends a new message', async () => {
    let body: unknown;
    const f = fakeFetch({ 'POST /v1.0/me/sendMail': (c: Call) => ((body = c.body), null) });
    await outlook({ token: async () => 'tok', fetch: f.fn }).send({
      to: [{ name: 'Gia', email: 'gia@example.com' }],
      subject: 'Hello',
      text: 'Hi Gia',
    });
    expect(body).toEqual({
      message: {
        subject: 'Hello',
        body: { contentType: 'Text', content: 'Hi Gia' },
        toRecipients: [{ emailAddress: { address: 'gia@example.com', name: 'Gia' } }],
        ccRecipients: [],
      },
      saveToSentItems: true,
    });
  });
});

describe('sign-in', () => {
  it('asks Google for offline access with PKCE and the account picker', () => {
    const url = new URL(
      authorizationUrl('gmail', {
        clientId: 'cid',
        redirectUri: 'https://w.example/cb',
        state: 's',
        challenge: 'c',
      }),
    );
    expect(url.origin + url.pathname).toBe('https://accounts.google.com/o/oauth2/v2/auth');
    expect(url.searchParams.get('scope')).toContain('gmail.modify');
    expect(url.searchParams.get('access_type')).toBe('offline');
    expect(url.searchParams.get('prompt')).toContain('select_account');
    expect(url.searchParams.get('code_challenge_method')).toBe('S256');
  });

  it('exchanges the code and keeps the refresh token on refresh', async () => {
    const forms: URLSearchParams[] = [];
    const f = fakeFetch({
      'POST /common/oauth2/v2.0/token': (c: Call) => {
        forms.push(c.body as URLSearchParams);
        return forms.length === 1
          ? { access_token: 'a1', refresh_token: 'r1', expires_in: 60 }
          : { access_token: 'a2', expires_in: 60 };
      },
    });
    const first = await exchangeCode('outlook', {
      clientId: 'cid',
      clientSecret: 'sec',
      code: 'code',
      verifier: 'v',
      redirectUri: 'https://w.example/cb',
      fetch: f.fn,
    });
    expect(first).toMatchObject({ access: 'a1', refresh: 'r1' });
    expect(forms[0]!.get('code_verifier')).toBe('v');
    expect(forms[0]!.get('scope')).toContain('Mail.Send');
    const next = await refreshTokens('outlook', {
      clientId: 'cid',
      clientSecret: 'sec',
      refreshToken: 'r1',
      fetch: f.fn,
    });
    expect(next).toMatchObject({ access: 'a2', refresh: 'r1' });
  });
});

describe('unified view', () => {
  it('merges accounts newest first and keeps each cursor', () => {
    const t = (id: string, date: string) => ({
      id,
      subject: id,
      snippet: '',
      from: [],
      date,
      unread: false,
      count: 1,
    });
    const merged = mergeThreads([
      {
        account: 'A',
        page: { threads: [t('a1', '2026-12-03'), t('a2', '2026-12-01')], next: 'na' },
      },
      { account: 'B', page: { threads: [t('b1', '2026-12-02')], next: null } },
    ]);
    expect(merged.threads.map((x) => `${x.account}:${x.id}`)).toEqual(['A:a1', 'B:b1', 'A:a2']);
    expect(merged.next).toEqual({ A: 'na', B: null });
  });
});
