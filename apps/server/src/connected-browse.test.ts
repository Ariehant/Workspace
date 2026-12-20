/** The drill-down adapters, each against a stand-in for its app's tools (no network). */
import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import type { MailAccount, Plugin } from '@workspace/storage-remote';
import { outlook } from '@workspace/mail';
import { startFakeMail } from '@workspace/mail/testing';
import { drive } from './connected/browse/drive';
import { mail } from './connected/browse/mail';
import { notion } from './connected/browse/notion';
import { jsonFromText, type BrowseEnv } from './connected/browse/types';

type Answer = (args: Record<string, unknown>) => unknown;

function envWith(
  tools: Record<string, Answer>,
  plugin: Partial<Plugin> = {},
): BrowseEnv & {
  calls: { tool: string; args: Record<string, unknown> }[];
} {
  const calls: { tool: string; args: Record<string, unknown> }[] = [];
  return {
    calls,
    plugin: { id: 'p1', name: 'App', catalogKey: null, ...plugin } as Plugin,
    accounts: [],
    has: (tool) => tool in tools,
    async call(tool, args) {
      calls.push({ tool, args });
      const value = tools[tool]!(args);
      const text = typeof value === 'string' ? value : JSON.stringify(value);
      return { text, json: typeof value === 'string' ? jsonFromText(value) : value };
    },
    openMail: async () => {
      throw new Error('no mail');
    },
  };
}

describe('Google Drive', () => {
  const files = (args: Record<string, unknown>) => {
    const q = String(args.query);
    if (q.includes("parentId = 'root'"))
      return {
        files: [
          {
            id: 'doc-aaaaaaaaaa',
            title: 'Arm spec',
            mimeType: 'application/vnd.google-apps.document',
          },
          { id: 'fld-bbbbbbbbbb', title: 'Robots', mimeType: 'application/vnd.google-apps.folder' },
        ],
      };
    if (q.includes("parentId = 'fld-bbbbbbbbbb'"))
      return {
        files: [{ id: 'pdf-cccccccccc', title: 'Wiring.pdf', mimeType: 'application/pdf' }],
      };
    if (q.includes('sharedWithMe = true')) return { files: [] };
    return { files: [{ id: '../x', title: 'bad id', mimeType: 'text/plain' }] };
  };

  it('My Drive → folders first → files, and narrows with the title', async () => {
    const env = envWith({ search_files: files, read_file_content: () => 'Wiring: red to 5V' });
    const roots = await drive.roots(env, '');
    expect(roots.map((r) => r.title)).toEqual(['My Drive', 'Shared with me']);
    const top = await drive.children(env, roots[0]!, '');
    expect(top.map((n) => [n.title, n.type, n.drillable])).toEqual([
      ['Robots', 'folder', true],
      ['Arm spec', 'Google Doc', false],
    ]);
    expect(top[0]!.url).toBe('https://drive.google.com/drive/folders/fld-bbbbbbbbbb');
    expect(top[1]!.url).toBe('https://drive.google.com/open?id=doc-aaaaaaaaaa');
    const inside = await drive.children(env, top[0]!, "wir'");
    expect(inside.map((n) => n.title)).toEqual(['Wiring.pdf']);
    expect(env.calls.at(-1)!.args.query).toBe(
      "parentId = 'fld-bbbbbbbbbb' and trashed = false and title contains 'wir\\''",
    );
    expect(await drive.read!(env, inside[0]!, 100)).toContain('red to 5V');
    // Something with an id that isn't Drive's is left out.
    expect(await drive.roots(env, 'bad')).toEqual([]);
  });

  it('shows nothing without its search tool', async () => {
    expect(await drive.roots(envWith({}), '')).toEqual([]);
  });
});

describe('Notion', () => {
  const page = 'https://www.notion.so/Lab-1111';
  const db = 'https://www.notion.so/Parts-2222';
  it('pages → child pages and databases → rows', async () => {
    const env = envWith({
      'notion-search': (args) =>
        args.data_source_url
          ? { results: [{ title: 'Servo', url: 'https://www.notion.so/Servo-3333', type: 'page' }] }
          : {
              results: [
                { title: 'Lab', url: page, type: 'page' },
                { title: 'Evil', url: 'https://evil.example/x' },
              ],
            },
      'notion-fetch': (args) =>
        args.id === page
          ? `# Lab\n<page url="https://www.notion.so/Notes-4444">Notes</page>\n<database url="${db}">Parts</database>`
          : `<database><data-source url="collection://abcd-1234">Parts</data-source></database>`,
    });
    const roots = await notion.roots(env, 'lab');
    expect(roots.map((r) => r.title)).toEqual(['Lab']);
    const children = await notion.children(env, roots[0]!, '');
    expect(children.map((c) => [c.title, c.type])).toEqual([
      ['Notes', 'page'],
      ['Parts', 'database'],
    ]);
    const rows = await notion.children(env, children[1]!, 'servo');
    expect(rows.map((r) => [r.title, r.type])).toEqual([['Servo', 'row']]);
    expect(env.calls.at(-1)!.args).toEqual({
      query: 'servo',
      data_source_url: 'collection://abcd-1234',
    });
  });
});

describe('mail', () => {
  it('Outlook: accounts → folders → threads → messages', async () => {
    const fake = await startFakeMail();
    try {
      const account = fake.addAccount({
        provider: 'outlook',
        email: 'ada@contoso.example',
        name: 'Ada',
        threads: [
          {
            id: 'c1',
            subject: 'Servo order',
            inbox: false,
            labels: ['Robots'],
            messages: [
              {
                id: 'm1',
                from: { name: 'Dev', email: 'dev@contoso.example' },
                to: [{ name: 'Ada', email: 'ada@contoso.example' }],
                date: '2026-12-02T09:00:00Z',
                text: 'Two servos shipped.',
              },
              {
                id: 'm2',
                from: { name: 'Ada', email: 'ada@contoso.example' },
                to: [{ name: 'Dev', email: 'dev@contoso.example' }],
                date: '2026-12-03T09:00:00Z',
                text: 'Thanks!',
              },
            ],
          },
        ],
      });
      fake.signInAs('outlook', account.email);
      // The fake's sign-in (PKCE), for an access token.
      const verifier = 'v'.repeat(43);
      const challenge = createHash('sha256').update(verifier).digest('base64url');
      const redirect = 'http://127.0.0.1/cb';
      const auth = new URL(fake.urls.MAIL_MICROSOFT_AUTH_URL!);
      auth.search = new URLSearchParams({
        redirect_uri: redirect,
        code_challenge: challenge,
        client_id: 'c',
        state: 's',
      }).toString();
      const back = await fetch(auth, { redirect: 'manual' });
      const code = new URL(back.headers.get('location')!).searchParams.get('code')!;
      const token = await fetch(fake.urls.MAIL_MICROSOFT_TOKEN_URL!, {
        method: 'POST',
        body: new URLSearchParams({
          grant_type: 'authorization_code',
          code,
          code_verifier: verifier,
          redirect_uri: redirect,
          client_id: 'c',
        }),
      }).then((r) => r.json() as Promise<{ access_token: string }>);
      const api = outlook({
        token: async () => token.access_token,
        base: fake.urls.MAIL_GRAPH_API_URL,
      });
      const accounts = [
        { id: 'a1', email: 'ada@contoso.example' },
        { id: 'a2', email: 'ada@other.example' },
      ] as MailAccount[];
      const env: BrowseEnv = {
        ...envWith({}, { catalogKey: 'outlook' }),
        accounts,
        openMail: async () => api,
      };
      const roots = await mail.roots(env, '');
      expect(roots.map((r) => [r.title, r.taggable])).toEqual([
        ['ada@contoso.example', false],
        ['ada@other.example', false],
      ]);
      const folders = await mail.children(env, roots[0]!, '');
      expect(folders.map((f) => f.title)).toEqual(['Inbox', 'Sent Items', 'Archive', 'Robots']);
      const threads = await mail.children(env, folders[3]!, '');
      expect(threads.map((t) => [t.title, t.drillable])).toEqual([['RE: Servo order', true]]);
      const messages = await mail.children(env, threads[0]!, '');
      expect(messages.map((m) => m.title)).toEqual(['Dev', 'Ada']);
      const one = await mail.read!(env, messages[0]!, 1000);
      expect(one).toContain('Two servos shipped.');
      expect(one).not.toContain('Thanks!');
      // An account that isn't theirs opens nothing.
      expect(
        await mail.children(env, { n: 'account', d: { a: 'zz' }, title: '', url: null }, ''),
      ).toEqual([]);
    } finally {
      await fake.close();
    }
  });
});
