/**
 * A fake Google and Microsoft for tests: sign-in (consent is automatic; PKCE checked), tokens
 * (with refresh), and enough of the Gmail API and Microsoft Graph for the Inbox. Point the
 * server's `MAIL_*_URL` settings at `fake.urls`.
 */
import { createHash, randomBytes } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { decodeBody, parseAddresses, toBase64Url } from './mime';
import type { MailAddress, MailProviderId } from './types';

export interface FakeMessage {
  id: string;
  from: MailAddress;
  to: MailAddress[];
  cc?: MailAddress[];
  date: string;
  text: string;
  html?: string;
  unread?: boolean;
}

export interface FakeThread {
  id: string;
  subject: string;
  inbox: boolean;
  /** The person's own labels (Gmail) or folders (Outlook) it is in. */
  labels?: string[];
  messages: FakeMessage[];
}

export interface FakeAccount {
  provider: MailProviderId;
  email: string;
  name: string;
  threads: FakeThread[];
  /**
   * More of its Microsoft Graph (OneDrive, Teams…): answers by path (`/me/drive/root/children`),
   * JSON or a file's bytes. Query parameters are ignored (they're kept in `graphCalls`).
   */
  graph?: Record<string, unknown>;
  /** What was sent from it: new messages and replies, as the fake understood them. */
  sent: {
    threadId: string | null;
    to: string[];
    cc: string[];
    subject: string;
    text: string;
    all?: boolean;
  }[];
}

export interface FakeMail {
  urls: Record<string, string>;
  accounts: Map<string, FakeAccount>;
  addAccount(account: Omit<FakeAccount, 'sent'>): FakeAccount;
  /** Graph reads beyond mail, as path and query (`/me/drive/root/children?$top=50`). */
  graphCalls: string[];
  /** Who signs in next with this provider (the account picker's choice). */
  signInAs(provider: MailProviderId, email: string): void;
  /** Seconds new access tokens last (under 60 makes the server refresh on every use). */
  expiresIn: number;
  refreshes: number;
  /** Refuse refresh tokens (the person revoked access). */
  revoked: boolean;
  /** Addresses Google says aren't verified (in its ID token). */
  unverified: Set<string>;
  /** Tokens Google was asked to revoke, and GitHub grants removed (their access tokens). */
  revokedTokens: string[];
  /** The GitHub account that signs in next (`/github/…`). */
  github: { id: number; login: string; email: string; verified: boolean };
  close(): Promise<void>;
}

/** An unsigned JWT (the fake's ID token: the server reads it straight from the token call). */
const jwt = (claims: Record<string, unknown>) =>
  ['{"alg":"none"}', JSON.stringify(claims)]
    .map((part) => Buffer.from(part).toString('base64url'))
    .join('.') + '.';

/** A stable id for an address (the account's id at the provider). */
const subOf = (email: string) => createHash('sha256').update(email).digest('hex').slice(0, 16);

const json = (res: ServerResponse, status: number, body: unknown) => {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(body === undefined ? '' : JSON.stringify(body));
};

const readBody = (req: IncomingMessage) =>
  new Promise<string>((resolve) => {
    let data = '';
    req.on('data', (c: Buffer) => (data += c.toString('utf8')));
    req.on('end', () => resolve(data));
  });

const fmt = (a: MailAddress) => (a.name ? `${a.name} <${a.email}>` : a.email);

export async function startFakeMail(): Promise<FakeMail> {
  const accounts = new Map<string, FakeAccount>();
  const next: Partial<Record<MailProviderId, string>> = {};
  const codes = new Map<
    string,
    { email: string; challenge: string; redirect: string; clientId: string }
  >();
  const access = new Map<string, { email: string; expires: number }>();
  const refresh = new Map<string, string>();
  let ids = 0;
  const id = (prefix: string) => `${prefix}${++ids}`;

  const fake: FakeMail = {
    urls: {},
    accounts,
    graphCalls: [],
    expiresIn: 3600,
    refreshes: 0,
    revoked: false,
    unverified: new Set(),
    revokedTokens: [],
    github: { id: 4242, login: 'ada', email: 'ada@github.example', verified: true },
    addAccount(a) {
      const account = { ...a, email: a.email.toLowerCase(), sent: [] };
      accounts.set(account.email, account);
      return account;
    },
    signInAs(provider, email) {
      next[provider] = email.toLowerCase();
    },
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };

  const issue = (email: string) => {
    const token = `at-${randomBytes(8).toString('hex')}`;
    access.set(token, { email, expires: Date.now() + fake.expiresIn * 1000 });
    return token;
  };

  /** The account a bearer token is for, of this provider. */
  const who = (req: IncomingMessage, provider: MailProviderId): FakeAccount | null => {
    const token = /^Bearer (.+)$/.exec(req.headers.authorization ?? '')?.[1];
    const t = token ? access.get(token) : undefined;
    const account = t && t.expires > Date.now() ? accounts.get(t.email) : undefined;
    return account?.provider === provider ? account : null;
  };

  function authorize(provider: MailProviderId, url: URL, res: ServerResponse) {
    const email =
      next[provider] ?? [...accounts.values()].find((a) => a.provider === provider)?.email ?? '';
    const redirect = url.searchParams.get('redirect_uri') ?? '';
    const code = randomBytes(12).toString('hex');
    codes.set(code, {
      email,
      challenge: url.searchParams.get('code_challenge') ?? '',
      redirect,
      clientId: url.searchParams.get('client_id') ?? '',
    });
    const back = new URL(redirect);
    back.searchParams.set('code', code);
    back.searchParams.set('state', url.searchParams.get('state') ?? '');
    res.writeHead(302, { location: back.toString() });
    res.end();
  }

  async function token(req: IncomingMessage, res: ServerResponse) {
    const form = new URLSearchParams(await readBody(req));
    if (form.get('grant_type') === 'authorization_code') {
      const c = codes.get(form.get('code') ?? '');
      codes.delete(form.get('code') ?? '');
      const verifier = form.get('code_verifier') ?? '';
      const challenge = toBase64Url(createHash('sha256').update(verifier).digest());
      if (
        !c ||
        c.challenge !== challenge ||
        c.redirect !== form.get('redirect_uri') ||
        c.clientId !== form.get('client_id')
      ) {
        return json(res, 400, { error: 'invalid_grant' });
      }
      if (c.email.startsWith('github:')) {
        // GitHub: a token that doesn't expire, no refresh token, no ID token.
        return json(res, 200, {
          access_token: issue(c.email),
          scope: 'repo,read:user',
          token_type: 'bearer',
        });
      }
      const r = `rt-${randomBytes(8).toString('hex')}`;
      refresh.set(r, c.email);
      return json(res, 200, {
        access_token: issue(c.email),
        refresh_token: r,
        expires_in: fake.expiresIn,
        id_token: jwt({
          iss: 'fake',
          aud: c.clientId,
          sub: subOf(c.email),
          oid: subOf(c.email),
          email: c.email,
          email_verified: !fake.unverified.has(c.email),
        }),
      });
    }
    if (form.get('grant_type') === 'refresh_token') {
      const email = refresh.get(form.get('refresh_token') ?? '');
      if (!email || fake.revoked)
        return json(res, 400, {
          error: 'invalid_grant',
          error_description: 'Token has been revoked.',
        });
      fake.refreshes++;
      return json(res, 200, { access_token: issue(email), expires_in: fake.expiresIn });
    }
    return json(res, 400, { error: 'unsupported_grant_type' });
  }

  // --- Gmail ---------------------------------------------------------------------------

  const gmailMessage = (t: FakeThread, m: FakeMessage, full: boolean) => ({
    id: m.id,
    threadId: t.id,
    labelIds: [...(t.inbox ? ['INBOX'] : []), ...(m.unread ? ['UNREAD'] : [])],
    snippet: m.text.slice(0, 100),
    internalDate: String(Date.parse(m.date)),
    payload: {
      mimeType: full && m.html ? 'multipart/alternative' : 'text/plain',
      headers: [
        { name: 'Subject', value: m === t.messages[0] ? t.subject : `Re: ${t.subject}` },
        { name: 'From', value: fmt(m.from) },
        { name: 'To', value: m.to.map(fmt).join(', ') },
        ...(m.cc?.length ? [{ name: 'Cc', value: m.cc.map(fmt).join(', ') }] : []),
        { name: 'Date', value: new Date(m.date).toUTCString() },
        { name: 'Message-ID', value: `<${m.id}@fake.mail>` },
      ],
      ...(full &&
        (m.html
          ? {
              parts: [
                {
                  mimeType: 'text/plain',
                  body: { data: toBase64Url(new TextEncoder().encode(m.text)) },
                },
                {
                  mimeType: 'text/html',
                  body: { data: toBase64Url(new TextEncoder().encode(m.html)) },
                },
              ],
            }
          : { body: { data: toBase64Url(new TextEncoder().encode(m.text)) } })),
    },
  });

  async function gmail(req: IncomingMessage, res: ServerResponse, path: string, url: URL) {
    const account = who(req, 'gmail');
    if (!account) return json(res, 401, { error: { code: 401, message: 'Invalid Credentials' } });
    const method = req.method ?? 'GET';
    if (method === 'GET' && path === '/profile')
      return json(res, 200, { emailAddress: account.email });
    if (method === 'GET' && path === '/labels') {
      const own = [...new Set(account.threads.flatMap((t) => t.labels ?? []))];
      return json(res, 200, {
        labels: [
          ...[
            'INBOX',
            'SENT',
            'STARRED',
            'IMPORTANT',
            'SPAM',
            'TRASH',
            'DRAFT',
            'CATEGORY_SOCIAL',
          ].map((id) => ({ id, name: id, type: 'system' })),
          ...own.map((name) => ({ id: `Label_${name}`, name, type: 'user' })),
        ],
      });
    }
    if (method === 'GET' && path === '/threads') {
      const q = url.searchParams.get('q')?.toLowerCase();
      const label = url.searchParams.get('labelIds') ?? 'INBOX';
      const inLabel = (t: FakeThread) =>
        label === 'INBOX'
          ? t.inbox
          : label.startsWith('Label_') && (t.labels ?? []).includes(label.slice(6));
      const all = account.threads
        .filter((t) => inLabel(t) && (!q || JSON.stringify(t).toLowerCase().includes(q)))
        .sort((a, b) => b.messages.at(-1)!.date.localeCompare(a.messages.at(-1)!.date));
      const size = Number(url.searchParams.get('maxResults') ?? 25);
      const start = Number(url.searchParams.get('pageToken') ?? 0);
      const page = all.slice(start, start + size);
      return json(res, 200, {
        threads: page.map((t) => ({ id: t.id })),
        ...(start + size < all.length && { nextPageToken: String(start + size) }),
      });
    }
    let m = /^\/threads\/([^/]+)$/.exec(path);
    if (method === 'GET' && m) {
      const t = account.threads.find((x) => x.id === decodeURIComponent(m![1]!));
      if (!t) return json(res, 404, { error: { message: 'Requested entity was not found.' } });
      const full = url.searchParams.get('format') === 'full';
      return json(res, 200, {
        id: t.id,
        messages: t.messages.map((x) => gmailMessage(t, x, full)),
      });
    }
    m = /^\/threads\/([^/]+)\/modify$/.exec(path);
    if (method === 'POST' && m) {
      const t = account.threads.find((x) => x.id === decodeURIComponent(m![1]!));
      if (!t) return json(res, 404, { error: { message: 'Requested entity was not found.' } });
      const body = JSON.parse(await readBody(req)) as {
        addLabelIds?: string[];
        removeLabelIds?: string[];
      };
      if (body.removeLabelIds?.includes('INBOX')) t.inbox = false;
      if (body.removeLabelIds?.includes('UNREAD')) for (const x of t.messages) x.unread = false;
      if (body.addLabelIds?.includes('UNREAD')) t.messages.at(-1)!.unread = true;
      return json(res, 200, { id: t.id });
    }
    if (method === 'POST' && path === '/messages/send') {
      const body = JSON.parse(await readBody(req)) as { raw: string; threadId?: string };
      const raw = decodeBody(body.raw);
      const [head, ...rest] = raw.split('\r\n\r\n');
      const header = (name: string) =>
        new RegExp(`^${name}: (.*)$`, 'mi').exec(head ?? '')?.[1]?.trim() ?? '';
      const text = decodeBody(rest.join('\r\n\r\n').replace(/\s+/g, '')).replace(/\r\n/g, '\n');
      const to = parseAddresses(header('To'));
      const cc = parseAddresses(header('Cc'));
      account.sent.push({
        threadId: body.threadId ?? null,
        to: to.map((a) => a.email),
        cc: cc.map((a) => a.email),
        subject: header('Subject'),
        text,
      });
      const message = {
        id: id('gm'),
        from: { name: account.name, email: account.email },
        to,
        cc,
        date: new Date().toISOString(),
        text,
      };
      const t = body.threadId ? account.threads.find((x) => x.id === body.threadId) : undefined;
      if (t) t.messages.push(message);
      return json(res, 200, { id: message.id, threadId: t?.id ?? id('gt') });
    }
    return json(res, 404, { error: { message: `fake gmail: no ${method} ${path}` } });
  }

  // --- Microsoft Graph -------------------------------------------------------------------

  const graphMessage = (t: FakeThread, m: FakeMessage) => ({
    id: m.id,
    conversationId: t.id,
    subject: m === t.messages[0] ? t.subject : `RE: ${t.subject}`,
    bodyPreview: m.text.slice(0, 100),
    from: { emailAddress: { name: m.from.name, address: m.from.email } },
    toRecipients: m.to.map((a) => ({ emailAddress: { name: a.name, address: a.email } })),
    ccRecipients: (m.cc ?? []).map((a) => ({ emailAddress: { name: a.name, address: a.email } })),
    receivedDateTime: m.date,
    isRead: !m.unread,
    body: m.html
      ? { contentType: 'html', content: m.html }
      : { contentType: 'text', content: m.text },
  });
  const conversationFilter = (url: URL) =>
    /^conversationId eq '((?:[^']|'')*)'$/
      .exec(url.searchParams.get('$filter') ?? '')?.[1]
      ?.replace(/''/g, "'");

  async function graph(req: IncomingMessage, res: ServerResponse, path: string, url: URL) {
    const account = who(req, 'outlook');
    if (!account)
      return json(res, 401, {
        error: { code: 'InvalidAuthenticationToken', message: 'Access token has expired.' },
      });
    const method = req.method ?? 'GET';
    const all = account.threads.flatMap((t) => t.messages.map((m) => ({ t, m })));
    const find = (messageId: string) => all.find((x) => x.m.id === decodeURIComponent(messageId));
    if (method === 'GET' && path === '/me') {
      return json(res, 200, {
        id: subOf(account.email),
        displayName: account.name,
        mail: account.email,
        userPrincipalName: account.email,
      });
    }
    const WELL_KNOWN: Record<string, string> = {
      inbox: 'Inbox',
      sentitems: 'Sent Items',
      archive: 'Archive',
      deleteditems: 'Deleted Items',
      junkemail: 'Junk Email',
      drafts: 'Drafts',
      outbox: 'Outbox',
    };
    const own = [...new Set(account.threads.flatMap((t) => t.labels ?? []))];
    if (method === 'GET' && path === '/me/mailFolders') {
      return json(res, 200, {
        value: [
          ...Object.entries(WELL_KNOWN).map(([k, displayName]) => ({
            id: `fld-${k}`,
            displayName,
          })),
          { id: 'fld-hidden', displayName: 'Conversation History', isHidden: true },
          ...own.map((name) => ({ id: `fld-user-${name}`, displayName: name })),
        ],
      });
    }
    let folder = /^\/me\/mailFolders\/([^/]+)$/.exec(path);
    if (method === 'GET' && folder) {
      const name = decodeURIComponent(folder[1]!);
      if (!WELL_KNOWN[name]) return json(res, 404, { error: { code: 'ErrorFolderNotFound' } });
      return json(res, 200, { id: `fld-${name}`, displayName: WELL_KNOWN[name] });
    }
    folder = /^\/me\/mailFolders\/([^/]+)\/messages$/.exec(path);
    if (method === 'GET' && (folder || path === '/me/messages')) {
      const id = folder ? decodeURIComponent(folder[1]!) : null;
      const inbox = id === 'inbox' || id === 'fld-inbox';
      const userFolder = id?.startsWith('fld-user-') ? id.slice(9) : null;
      if (id && !inbox && !userFolder) return json(res, 200, { value: [] }); // other well-known folders: empty here
      const conversation = conversationFilter(url);
      const search = url.searchParams.get('$search')?.replace(/"/g, '').toLowerCase();
      const list = all
        .filter(
          ({ t }) =>
            (!inbox || t.inbox) &&
            (!userFolder || (t.labels ?? []).includes(userFolder)) &&
            (conversation === undefined || t.id === conversation),
        )
        .filter(
          ({ t, m }) =>
            !search || JSON.stringify({ s: t.subject, m }).toLowerCase().includes(search),
        )
        .sort((a, b) => b.m.date.localeCompare(a.m.date));
      const top = Number(url.searchParams.get('$top') ?? 10);
      const skip = Number(url.searchParams.get('$skip') ?? 0);
      const page = list.slice(skip, skip + top);
      const more = new URL(url.toString());
      more.searchParams.set('$skip', String(skip + top));
      return json(res, 200, {
        value: page.map(({ t, m }) => graphMessage(t, m)),
        ...(skip + top < list.length && { '@odata.nextLink': more.toString() }),
      });
    }
    let m = /^\/me\/messages\/([^/]+)\/(reply|replyAll)$/.exec(path);
    if (method === 'POST' && m) {
      const found = find(m[1]!);
      if (!found)
        return json(res, 404, {
          error: { message: 'The specified object was not found in the store.' },
        });
      const body = JSON.parse(await readBody(req)) as { comment: string };
      const all = m[2] === 'replyAll';
      const to = [found.m.from.email];
      const cc = all
        ? [...found.m.to, ...(found.m.cc ?? [])]
            .map((a) => a.email)
            .filter((e) => e !== account.email)
        : [];
      account.sent.push({
        threadId: found.t.id,
        to,
        cc,
        subject: `RE: ${found.t.subject}`,
        text: body.comment,
        all,
      });
      found.t.messages.push({
        id: id('om'),
        from: { name: account.name, email: account.email },
        to: to.map((email) => ({ name: '', email })),
        date: new Date().toISOString(),
        text: body.comment,
      });
      return json(res, 202, undefined);
    }
    if (method === 'POST' && path === '/me/sendMail') {
      const body = JSON.parse(await readBody(req)) as {
        message: {
          subject: string;
          body: { content: string };
          toRecipients: { emailAddress: { address: string } }[];
          ccRecipients?: { emailAddress: { address: string } }[];
        };
      };
      account.sent.push({
        threadId: null,
        to: body.message.toRecipients.map((r) => r.emailAddress.address),
        cc: (body.message.ccRecipients ?? []).map((r) => r.emailAddress.address),
        subject: body.message.subject,
        text: body.message.body.content,
      });
      return json(res, 202, undefined);
    }
    m = /^\/me\/messages\/([^/]+)\/move$/.exec(path);
    if (method === 'POST' && m) {
      const found = find(m[1]!);
      if (!found)
        return json(res, 404, {
          error: { message: 'The specified object was not found in the store.' },
        });
      found.t.inbox = false;
      return json(res, 201, { id: found.m.id });
    }
    m = /^\/me\/messages\/([^/]+)$/.exec(path);
    if (method === 'PATCH' && m) {
      const found = find(m[1]!);
      if (!found)
        return json(res, 404, {
          error: { message: 'The specified object was not found in the store.' },
        });
      const body = JSON.parse(await readBody(req)) as { isRead: boolean };
      found.m.unread = !body.isRead;
      return json(res, 200, graphMessage(found.t, found.m));
    }
    const fixture = method === 'GET' ? account.graph?.[decodeURIComponent(path)] : undefined;
    if (fixture !== undefined) {
      fake.graphCalls.push(`${decodeURIComponent(path)}${decodeURIComponent(url.search)}`);
      if (fixture instanceof Uint8Array) {
        res.writeHead(200, { 'content-type': 'application/octet-stream' });
        return res.end(Buffer.from(fixture));
      }
      return json(res, 200, fixture);
    }
    return json(res, 404, { error: { message: `fake graph: no ${method} ${path}` } });
  }

  const server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://fake');
    const p = url.pathname;
    const handle = async () => {
      if (p === '/google/auth') return authorize('gmail', url, res);
      if (p === '/microsoft/auth') return authorize('outlook', url, res);
      if (
        (p === '/google/token' || p === '/microsoft/token' || p === '/github/token') &&
        req.method === 'POST'
      )
        return token(req, res);
      if (p === '/github/auth') {
        // GitHub's consent: the configured account, its code bound to the PKCE challenge.
        const redirect = url.searchParams.get('redirect_uri') ?? '';
        const code = randomBytes(12).toString('hex');
        codes.set(code, {
          email: `github:${fake.github.login}`,
          challenge: url.searchParams.get('code_challenge') ?? '',
          redirect,
          clientId: url.searchParams.get('client_id') ?? '',
        });
        const back = new URL(redirect);
        back.searchParams.set('code', code);
        back.searchParams.set('state', url.searchParams.get('state') ?? '');
        res.writeHead(302, { location: back.toString() });
        return res.end();
      }
      if (p === '/google/revoke' && req.method === 'POST') {
        const form = new URLSearchParams(await readBody(req));
        fake.revokedTokens.push(form.get('token') ?? '');
        return json(res, 200, {});
      }
      if (p.startsWith('/github/api/')) {
        const token = /^Bearer (.+)$/.exec(req.headers.authorization ?? '')?.[1];
        const rest = p.slice('/github/api'.length);
        if (req.method === 'DELETE' && /^\/applications\/[^/]+\/grant$/.test(rest)) {
          const body = JSON.parse((await readBody(req)) || '{}') as { access_token?: string };
          fake.revokedTokens.push(body.access_token ?? '');
          res.writeHead(204);
          return res.end();
        }
        const t = token ? access.get(token) : undefined;
        if (!t?.email.startsWith('github:')) return json(res, 401, { message: 'Bad credentials' });
        if (rest === '/user')
          return json(res, 200, { id: fake.github.id, login: fake.github.login, name: 'Ada' });
        if (rest === '/user/emails')
          return json(res, 200, [
            { email: fake.github.email, primary: true, verified: fake.github.verified },
          ]);
      }
      if (p.startsWith('/gmail/v1/users/me'))
        return gmail(req, res, p.slice('/gmail/v1/users/me'.length), url);
      if (p.startsWith('/graph/v1.0')) return graph(req, res, p.slice('/graph/v1.0'.length), url);
      return json(res, 404, { error: 'not found' });
    };
    handle().catch((e: unknown) => json(res, 500, { error: { message: String(e) } }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  fake.urls = {
    MAIL_GOOGLE_AUTH_URL: `${base}/google/auth`,
    MAIL_GOOGLE_TOKEN_URL: `${base}/google/token`,
    MAIL_GMAIL_API_URL: `${base}/gmail/v1/users/me`,
    MAIL_MICROSOFT_AUTH_URL: `${base}/microsoft/auth`,
    MAIL_MICROSOFT_TOKEN_URL: `${base}/microsoft/token`,
    MAIL_GRAPH_API_URL: `${base}/graph/v1.0`,
    OAUTH_GOOGLE_REVOKE_URL: `${base}/google/revoke`,
    OAUTH_GITHUB_AUTH_URL: `${base}/github/auth`,
    OAUTH_GITHUB_TOKEN_URL: `${base}/github/token`,
    OAUTH_GITHUB_API_URL: `${base}/github/api`,
  };
  return fake;
}
