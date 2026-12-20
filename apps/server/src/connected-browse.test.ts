/** The drill-down adapters, each against a stand-in for its app's tools (no network). */
import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import type { MailAccount, Plugin } from '@workspace/storage-remote';
import { outlook } from '@workspace/mail';
import { startFakeMail } from '@workspace/mail/testing';
import { catalogApp } from '@workspace/core';
import { drive } from './connected/browse/drive';
import { genericAdapter } from './connected/browse/generic';
import { recipeAdapter } from './connected/browse/recipe';
import { mail } from './connected/browse/mail';
import { notion } from './connected/browse/notion';
import { jsonFromText, type BrowseEnv, type BrowseNode } from './connected/browse/types';

type Answer = (args: Record<string, unknown>) => unknown;

function envWith(
  tools: Record<string, Answer>,
  plugin: Partial<Plugin> = {},
  options: {
    schemas?: Record<string, Record<string, unknown>>;
    siblings?: Record<string, BrowseEnv>;
  } = {},
): BrowseEnv & {
  calls: { tool: string; args: Record<string, unknown> }[];
} {
  const calls: { tool: string; args: Record<string, unknown> }[] = [];
  return {
    calls,
    plugin: { id: 'p1', name: 'App', catalogKey: null, ...plugin } as Plugin,
    accounts: [],
    tools: Object.keys(tools).map((name) => ({
      name,
      title: null,
      description: '',
      readOnly: true,
      inputSchema: options.schemas?.[name] ?? { type: 'object' },
    })),
    sibling: (key) => options.siblings?.[key] ?? null,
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

const obj = (properties: Record<string, unknown>, required: string[] = []) => ({
  type: 'object',
  properties,
  required,
});
const str = { type: 'string' };
const titles = (nodes: BrowseNode[]) => nodes.map((n) => n.title);

describe('any app, from its tools (generic)', () => {
  const issues = [
    {
      id: 'i1',
      identifier: 'ROB-1',
      title: 'Gripper slips',
      state: 'Todo',
      url: 'https://t.example/i1',
    },
    { id: 'i2', identifier: 'ROB-2', title: 'Arm drifts', state: 'Done' },
  ];
  const tools: Record<string, Answer> = {
    list_teams: () => ({ teams: [{ id: 't1', name: 'Robotics' }] }),
    list_projects: (a) => ({ projects: a.teamId === 't1' ? [{ id: 'p1', name: 'Arm v2' }] : [] }),
    list_issues: (a) => ({ issues: a.teamId === 't1' ? issues : [], total: 2 }),
    get_issue: (a) => ({ id: a.id, title: 'Gripper slips', description: 'Torque too low' }),
    list_pages: (a) =>
      a.parent_id === 'pg1'
        ? [{ id: 'pg2', title: 'Wiring' }]
        : a.parent_id
          ? []
          : [{ id: 'pg1', title: 'Lab notes' }],
    get_me: () => ({ id: 'u1' }),
    search: () => ({ results: [] }),
  };
  const schemas = {
    list_teams: obj({ limit: { type: 'integer', maximum: 10 } }),
    list_projects: obj({ teamId: str }, ['teamId']),
    list_issues: obj({ teamId: str, projectId: str }, ['teamId']),
    get_issue: obj({ id: str }, ['id']),
    list_pages: obj({ parent_id: str }),
  };

  it('lists → things → the lists they fill, and reads one', async () => {
    const env = envWith(tools, { name: 'Tracker' }, { schemas });
    const generic = genericAdapter();
    const roots = await generic.roots(env, '');
    // Only lists that need nothing come first; never a who-am-I or the search tool.
    expect(titles(roots)).toEqual(['Teams', 'Pages']);
    const teams = await generic.children(env, roots[0]!, '');
    expect(env.calls.at(-1)).toEqual({ tool: 'list_teams', args: { limit: 10 } });
    expect(teams.map((t) => [t.title, t.drillable])).toEqual([['Robotics', true]]);
    // A team opens into what its id fills: projects and issues, not more teams.
    const inTeam = await generic.children(env, teams[0]!, '');
    expect(titles(inTeam)).toEqual(['Projects', 'Issues']);
    const found = await generic.children(env, inTeam[1]!, '');
    expect(env.calls.at(-1)).toEqual({ tool: 'list_issues', args: { teamId: 't1' } });
    expect(found.map((i) => [i.title, i.subtitle, i.url])).toEqual([
      ['Gripper slips', expect.stringContaining('ROB-1'), 'https://t.example/i1'],
      ['Arm drifts', expect.stringContaining('ROB-2'), null],
    ]);
    // An issue has nothing more to list (its team's issues aren't inside it), but reads.
    expect(found[0]!.drillable).toBe(false);
    expect(await generic.read!(env, found[0]!, 500)).toContain('Torque too low');
    expect(env.calls.at(-1)).toEqual({ tool: 'get_issue', args: { id: 'i1' } });
    // A project, opened: issues for its team and itself.
    const projects = await generic.children(env, inTeam[0]!, '');
    const inProject = await generic.children(env, projects[0]!, '');
    expect(titles(inProject)).toEqual(['Gripper slips', 'Arm drifts']);
    expect(env.calls.at(-1)).toEqual({
      tool: 'list_issues',
      args: { teamId: 't1', projectId: 'p1' },
    });
  });

  it('pages inside pages, by their parent', async () => {
    const env = envWith(tools, {}, { schemas });
    const generic = genericAdapter();
    const pages = await generic.children(env, (await generic.roots(env, ''))[1]!, '');
    expect(pages.map((p) => [p.title, p.drillable])).toEqual([['Lab notes', true]]);
    const inside = await generic.children(env, pages[0]!, '');
    expect(titles(inside)).toEqual(['Wiring']);
    expect(env.calls.at(-1)).toEqual({ tool: 'list_pages', args: { parent_id: 'pg1' } });
  });

  it('follows the app’s hints, and uses only tools that are there', async () => {
    const env = envWith(tools, {}, { schemas });
    const hinted = genericAdapter({ roots: ['list_pages', 'gone'], labels: {} });
    expect(titles(await hinted.roots(env, ''))).toEqual(['Pages']);
    // Hints for tools it doesn't have: everything, as without hints.
    expect(titles(await genericAdapter({ roots: ['gone'] }).roots(env, ''))).toEqual([
      'Teams',
      'Pages',
    ]);
    expect(await genericAdapter().roots(envWith({}), '')).toEqual([]);
  });
});

describe('recipes', () => {
  it('Jira: sites → projects → issues, with links and reads', async () => {
    const recipe = catalogApp('atlassian')!.browse!.levels!;
    const env = envWith({
      getAccessibleAtlassianResources: () => [
        { id: 'cloud-1', name: 'acme', url: 'https://acme.atlassian.net' },
      ],
      getVisibleJiraProjects: (a) => ({
        values: a.cloudId === 'cloud-1' ? [{ id: '10', key: 'ROB', name: 'Robots' }] : [],
      }),
      searchJiraIssuesUsingJql: (a) => ({
        issues: String(a.jql).startsWith('project = "ROB"')
          ? [
              {
                id: '1001',
                key: 'ROB-7',
                fields: { summary: 'Servo jitter', status: { name: 'Open' } },
              },
            ]
          : [],
      }),
      getJiraIssue: (a) => `# ${a.issueIdOrKey}\nServo jitter at 5V`,
      getConfluenceSpaces: () => ({ results: [{ id: 's1', key: 'LAB', name: 'Lab' }] }),
      getPagesInConfluenceSpace: () => ({ results: [{ id: '501', title: 'Gripper' }] }),
      getConfluencePageDescendants: (a) => ({
        results: a.pageId === '501' ? [{ id: '502', title: 'Fingers' }] : [],
      }),
    });
    const adapter = recipeAdapter(recipe);
    const sites = await adapter.roots(env, '');
    expect(sites.map((s) => [s.title, s.drillable])).toEqual([['acme', true]]);
    const inSite = await adapter.children(env, sites[0]!, '');
    expect(titles(inSite)).toEqual(['Jira projects', 'Confluence spaces']);
    const projects = await adapter.children(env, inSite[0]!, '');
    expect(titles(projects)).toEqual(['Robots']);
    const issues = await adapter.children(env, projects[0]!, '');
    expect(issues.map((i) => [i.title, i.url])).toEqual([
      ['Servo jitter', 'https://acme.atlassian.net/browse/ROB-7'],
    ]);
    expect(await adapter.read!(env, issues[0]!, 200)).toContain('Servo jitter at 5V');
    // Confluence: pages inside pages, as deep as they go.
    const spaces = await adapter.children(env, inSite[1]!, '');
    const pages = await adapter.children(env, spaces[0]!, '');
    expect(pages.map((p) => [p.title, p.drillable])).toEqual([['Gripper', true]]);
    const deeper = await adapter.children(env, pages[0]!, '');
    expect(titles(deeper)).toEqual(['Fingers']);
    expect(env.calls.at(-1)!.args).toEqual({ cloudId: 'cloud-1', pageId: '501' });
    expect(deeper[0]!.url).toBe('https://acme.atlassian.net/wiki/pages/viewpage.action?pageId=502');
  });

  it('Slack: channels (narrowed by the words) → messages → a thread', async () => {
    const env = envWith({
      slack_search_channels: (a) => ({
        channels: [{ id: 'C1', name: `robots${a.query ? `-${a.query}` : ''}` }],
      }),
      slack_read_channel: (a) => ({
        messages: a.channel_id === 'C1' ? [{ ts: '17.1', text: 'Arm is up', user: 'U1' }] : [],
      }),
      slack_read_thread: (a) => ({
        messages: a.message_ts === '17.1' ? [{ ts: '17.2', text: 'Nice' }] : [],
      }),
    });
    const adapter = recipeAdapter(catalogApp('slack')!.browse!.levels!);
    expect(titles(await adapter.roots(env, 'hw'))).toEqual(['robots-hw']);
    const channels = await adapter.roots(env, '');
    expect(env.calls.at(-1)!.args).toEqual({});
    const messages = await adapter.children(env, channels[0]!, '');
    expect(titles(messages)).toEqual(['Arm is up']);
    const thread = await adapter.children(env, messages[0]!, '');
    expect(titles(thread)).toEqual(['Nice']);
    expect(env.calls.at(-1)!.args).toEqual({ channel_id: 'C1', message_ts: '17.1' });
  });

  it('another Workspace: pages → what’s inside, as deep as it goes', async () => {
    const env = envWith({
      list_pages: (a) => ({
        pages: !a.page_id
          ? [{ id: 'w1', title: 'Robots', kind: 'page', url: 'https://ws.example/w1' }]
          : a.page_id === 'w1'
            ? [{ id: 'w2', title: 'Builds', kind: 'database' }]
            : a.page_id === 'w2'
              ? [{ id: 'w3', title: 'Arm v1', kind: 'row' }]
              : [],
      }),
      fetch: (a) => ({ id: a.id, title: 'Arm v1', text: '# Arm v1\nShipped' }),
    });
    const adapter = recipeAdapter(catalogApp('workspace')!.browse!.levels!);
    const top = await adapter.roots(env, '');
    expect(top.map((p) => [p.title, p.url])).toEqual([['Robots', 'https://ws.example/w1']]);
    const db = await adapter.children(env, top[0]!, '');
    expect(db.map((p) => [p.title, p.subtitle])).toEqual([['Builds', 'database']]);
    const rows = await adapter.children(env, db[0]!, '');
    expect(titles(rows)).toEqual(['Arm v1']);
    expect(env.calls.at(-1)).toEqual({ tool: 'list_pages', args: { page_id: 'w2' } });
    expect(await adapter.read!(env, rows[0]!, 200)).toContain('Shipped');
    expect(env.calls.at(-1)).toEqual({ tool: 'fetch', args: { id: 'w3' } });
  });

  it('a level whose tool isn’t there isn’t shown', async () => {
    const adapter = recipeAdapter(catalogApp('slack')!.browse!.levels!);
    expect(await adapter.roots(envWith({}), '')).toEqual([]);
  });
});
