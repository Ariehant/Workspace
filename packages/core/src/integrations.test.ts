import { describe, expect, it } from 'vitest';
import {
  INTEGRATION_CATALOG,
  answerMarkdown,
  catalogApp,
  catalogAppForLink,
  foundItems,
  linkOnHosts,
  previewCallFor,
  previewFrom,
  searchArgs,
  searchToolFor,
  searchToolsFor,
  describeFound,
  identityFrom,
  tokenHeaderValue,
  type BrowseLevel,
} from './integrations';

const tool = (name: string, readOnly = true, query = true) => ({
  name,
  readOnly,
  inputSchema: query ? { type: 'object', properties: { query: { type: 'string' } } } : {},
});

describe('integrations', () => {
  it('lists each app once, with an https address (or none, asked for)', () => {
    const keys = INTEGRATION_CATALOG.map((a) => a.key);
    expect(new Set(keys).size).toBe(keys.length);
    for (const app of INTEGRATION_CATALOG) {
      if (app.url) expect(app.url).toMatch(/^https:\/\//);
      if (app.signIn === 'token') expect(app.token).toBeTruthy();
      if (app.signIn === 'oauth-client') expect(app.clientHelp).toBeTruthy();
    }
    expect(catalogApp('nope')).toBe(null);
  });

  it('lists Microsoft 365’s apps under one heading, each served here with its own scopes', () => {
    const suite = INTEGRATION_CATALOG.filter((a) => a.suite === 'microsoft-365');
    expect(suite.map((a) => a.name)).toEqual([
      'Outlook',
      'OneDrive',
      'SharePoint',
      'Microsoft Teams',
      'Outlook Calendar',
      'Microsoft To Do',
      'OneNote',
    ]);
    for (const app of INTEGRATION_CATALOG.filter((a) => a.signIn === 'builtin')) {
      expect(app.builtin?.provider, app.key).toBeTruthy();
      expect(app.native, app.key).toBeTruthy();
    }
    for (const app of suite.filter((a) => !a.mail)) {
      expect(app.signIn).toBe('builtin');
      const scopes = app.builtin!.scopes;
      expect(scopes).toEqual(expect.arrayContaining(['offline_access', 'openid', 'User.Read']));
      // Only reads; nothing an admin must consent to.
      expect(scopes.join(' ')).not.toMatch(/Write|ChannelMessage|Mail\./);
    }
  });

  it('has drill-down recipes whose templates name only what is opened above them', () => {
    const kindsIn = (value: unknown): string[] =>
      [...JSON.stringify(value ?? '').matchAll(/\$([a-z][\w-]*)\./g)].map((m) => m[1]!);
    const check = (level: BrowseLevel, above: string[], where: string) => {
      expect(level.label, where).toBeTruthy();
      expect(level.tools.length, where).toBeGreaterThan(0);
      expect(level.kind, where).toMatch(/^[a-z][\w-]*$/);
      for (const k of kindsIn(level.args)) expect(above, `${where} args`).toContain(k);
      const mine = [...above, level.kind];
      for (const k of kindsIn([level.link, level.read, level.recurse])) {
        expect(mine, `${where} link/read`).toContain(k);
      }
      level.children?.forEach((c, i) => check(c, mine, `${where}.${i}`));
    };
    let withRecipes = 0;
    for (const app of INTEGRATION_CATALOG) {
      app.browse?.levels?.forEach((l, i) => check(l, [], `${app.key}.${i}`));
      if (app.browse) withRecipes++;
    }
    expect(withRecipes).toBeGreaterThanOrEqual(6);
  });

  it('lists Google Workspace’s apps under one heading, each with its own read-only scope', () => {
    const suite = INTEGRATION_CATALOG.filter((a) => a.suite === 'google-workspace');
    expect(suite.map((a) => a.key)).toEqual([
      'google-drive',
      'gmail',
      'google-docs',
      'google-sheets',
      'google-slides',
      'google-calendar',
      'google-chat',
      'google-tasks',
    ]);
    for (const app of suite.filter((a) => !a.mail)) {
      expect(app.builtin?.provider).toBe('google');
      expect(app.url).toMatch(/^https:\/\/\w+mcp\.googleapis\.com\/mcp\/v1$/);
      for (const scope of app.builtin!.scopes.filter((x) => x.startsWith('https://'))) {
        expect(scope).toMatch(/readonly$/);
      }
    }
  });

  it('has logos where Simple Icons has one, and the letter otherwise', () => {
    for (const app of INTEGRATION_CATALOG) {
      if (!app.icon) continue;
      expect(app.icon.hex).toMatch(/^#[0-9A-F]{6}$/i);
      expect(app.icon.path).toMatch(/^[Mm][\d.\s,-]/);
    }
    expect(catalogApp('github')?.icon).toBeTruthy();
    expect(catalogApp('slack')?.icon).toBeUndefined();
    expect(catalogApp('workspace')?.icon).toBeUndefined();
  });

  it('puts the word before a token once', () => {
    const github = catalogApp('github');
    expect(tokenHeaderValue(github, ' ghp_1 ')).toBe('Bearer ghp_1');
    expect(tokenHeaderValue(github, 'bearer ghp_1')).toBe('bearer ghp_1');
    expect(tokenHeaderValue(null, 'k-1')).toBe('k-1');
  });

  it('finds the tool to search with: the recipe, else a read-only search(query)', () => {
    const github = catalogApp('github');
    expect(searchToolFor(github, [tool('search_issues'), tool('search')])).toEqual({
      tool: 'search_issues',
      queryArg: 'query',
      kind: 'issue',
    });
    // GitHub also searches repositories, when it lists that tool.
    expect(
      searchToolsFor(github, [tool('search_issues'), tool('search_repositories')]).map(
        (r) => r.tool,
      ),
    ).toEqual(['search_issues', 'search_repositories']);
    expect(searchToolsFor(github, [tool('search_repositories')])).toEqual([]);
    // The recipe's tool doesn't say it only reads: not used for searching.
    expect(searchToolFor(github, [tool('search_issues', false), tool('search')])).toEqual({
      tool: 'search',
      queryArg: 'query',
    });
    // The recipe's tool turned off: the generic one.
    expect(
      searchToolFor(github, [tool('search_issues'), tool('search')], ['search_issues']),
    ).toEqual({ tool: 'search', queryArg: 'query' });
    expect(searchToolFor(null, [tool('search', false)])).toBe(null);
    expect(searchToolFor(null, [tool('find')])).toBe(null);
    expect(searchToolFor(null, [tool('search')], ['search'])).toBe(null);
  });

  it('reads what a search found, structured or as JSON text', () => {
    // Workspace's own search: structured results.
    expect(
      foundItems(
        { results: [{ id: 'p1', title: 'Robots', url: 'https://w/p1', text: 'Arms' }] },
        '',
      ),
    ).toEqual([
      { title: 'Robots', url: 'https://w/p1', snippet: 'Arms', kind: 'item', subtitle: 'Item' },
    ]);
    // GitHub's search_issues: JSON text with items.
    const github = JSON.stringify({
      total_count: 1,
      items: [
        { title: 'Gripper slips', html_url: 'https://github.com/x/y/issues/2', body: 'It\n slips' },
      ],
    });
    expect(foundItems(null, github, 8, undefined, 'issue')).toEqual([
      {
        title: 'Gripper slips',
        url: 'https://github.com/x/y/issues/2',
        snippet: 'It slips',
        kind: 'issue',
        subtitle: 'Issue',
      },
    ]);
    // A bare list; a link that isn't http is dropped; plain text gives nothing.
    expect(foundItems(null, '[{"identifier":"ENG-1","url":"javascript:alert(1)"}]')).toEqual([
      { title: 'ENG-1', url: null, snippet: null, kind: 'item', subtitle: 'Item ENG-1' },
    ]);
    expect(foundItems(null, 'No issues found')).toEqual([]);
  });

  it('turns an answer into Markdown for a page', () => {
    expect(answerMarkdown({ results: [{ title: 'A [b]', url: 'https://x/a' }] }, '')).toBe(
      '- [A \\[b\\]](https://x/a)',
    );
    expect(answerMarkdown(null, '{"count": 2}')).toBe('```json\n{\n  "count": 2\n}\n```');
    expect(answerMarkdown(null, '# Report\n\nAll good.')).toBe('# Report\n\nAll good.');
  });

  it('reads a link with the app’s tool, only one that reads', () => {
    const github = catalogApp('github');
    const issue = 'https://github.com/ada/arm/issues/12';
    const tools = [tool('issue_read'), tool('get_pull_request'), tool('create_issue', false)];
    expect(previewCallFor(github, 'https://api.githubcopilot.com/mcp/', issue, tools)).toEqual({
      tool: 'issue_read',
      args: { method: 'get', owner: 'ada', repo: 'arm', issue_number: 12 },
    });
    expect(
      previewCallFor(
        github,
        'https://api.githubcopilot.com/mcp/',
        'https://github.com/ada/arm/pull/3',
        tools,
      ),
    ).toEqual({ tool: 'get_pull_request', args: { owner: 'ada', repo: 'arm', pullNumber: 3 } });
    // Its tool not listed, or turned off, or one that writes: nothing.
    expect(previewCallFor(github, 'https://x/mcp', issue, [tool('issue_read', false)])).toBe(null);
    expect(previewCallFor(github, 'https://x/mcp', issue, tools, ['issue_read'])).toBe(null);
    expect(previewCallFor(github, 'https://x/mcp', 'https://github.com/ada', tools)).toBe(null);
    // Another Workspace: a page link on its own server, read with fetch.
    const page = 'https://lab.example.com/w/0e1f2a3b-0000-4000-8000-0000000000b1#page=p-1';
    expect(previewCallFor(null, 'https://lab.example.com/mcp', page, [tool('fetch')])).toEqual({
      tool: 'fetch',
      args: { id: 'p-1' },
    });
    expect(previewCallFor(null, 'https://other.example.com/mcp', page, [tool('fetch')])).toBe(null);
  });

  it('makes a preview from what was read', () => {
    expect(
      previewFrom({ title: 'Robots', text: '# Robots\n\nArms and **grippers**.' }, ''),
    ).toEqual({
      title: 'Robots',
      description: 'Arms and grippers.',
    });
    expect(
      previewFrom(null, '{"identifier":"ENG-12","title":"Gripper slips","description":"It slips"}'),
    ).toEqual({
      title: 'ENG-12: Gripper slips',
      description: 'It slips',
    });
    expect(
      previewFrom(null, JSON.stringify({ key: 'LAB-3', fields: { summary: 'Calibrate' } })),
    ).toEqual({
      title: 'LAB-3: Calibrate',
      description: '',
    });
    expect(previewFrom(null, '# Issue 42\nTimeout in the arm controller')).toEqual({
      title: 'Issue 42',
      description: 'Timeout in the arm controller',
    });
    expect(previewFrom(null, '{"count": 1}')).toBe(null);
    expect(previewFrom(null, '')).toBe(null);
  });

  it('knows whose link it is: every app has its hosts, subdomains with *.', () => {
    expect(catalogAppForLink('https://github.com/ada/arm/issues/12')?.key).toBe('github');
    expect(catalogAppForLink('https://docs.google.com/spreadsheets/d/1abcDEFghijk/edit')?.key).toBe(
      'google-drive',
    );
    expect(catalogAppForLink('https://lab.slack.com/archives/C1/p2')?.key).toBe('slack');
    expect(catalogAppForLink('https://lab.atlassian.net/browse/ARM-1')?.key).toBe('atlassian');
    expect(catalogAppForLink('https://team.notion.site/Page-1')?.key).toBe('notion');
    expect(catalogAppForLink('https://slack.com.evil.io/x')).toBe(null);
    expect(catalogAppForLink('http://github.com/ada/arm')).toBe(null);
    expect(catalogAppForLink('not a link')).toBe(null);
    expect(linkOnHosts('https://a.sentry.io/issues/1', ['*.sentry.io'])).toBe(true);
    expect(linkOnHosts('https://sentry.io/issues/1', ['*.sentry.io'])).toBe(false);
    // Mail apps bring mail into the Inbox; they don't preview links.
    for (const app of INTEGRATION_CATALOG) {
      if (app.key !== 'workspace' && !app.mail) {
        expect(app.hosts.length, app.key).toBeGreaterThan(0);
      }
    }
  });

  it('searches Drive in its query language, and links what it found by id', () => {
    const drive = catalogApp('google-drive')!;
    const how = searchToolFor(drive, [tool('search_files')])!;
    expect(searchArgs(how, "Ada's BOM")).toEqual({ query: "fullText contains 'Ada\\'s BOM'" });
    expect(searchArgs({ tool: 'search', queryArg: 'query' }, 'arm')).toEqual({ query: 'arm' });
    const found = foundItems(
      { files: [{ id: '1abcDEFghijkLMN', title: 'Gripper BOM', contentSnippet: 'Fingers: 2' }] },
      '',
      8,
      how.itemUrl,
      how.kind,
    );
    expect(found).toEqual([
      {
        title: 'Gripper BOM',
        url: 'https://drive.google.com/open?id=1abcDEFghijkLMN',
        snippet: 'Fingers: 2',
        kind: 'file',
        subtitle: 'File',
      },
    ]);
  });

  it('says what a found thing is in words, never ids or field names', () => {
    expect(
      describeFound({
        title: 'Arm drifts',
        number: 12,
        state: 'open',
        repository_url: 'https://api.github.com/repos/ada/arm',
        html_url: 'https://github.com/ada/arm/pull/12',
        pull_request: {},
        updated_at: '2026-03-04T10:00:00Z',
      }),
    ).toEqual({
      kind: 'pull request',
      subtitle: 'Pull request #12 · ada/arm · open · edited 2026-03-04',
    });
    expect(
      describeFound({
        full_name: 'ada/arm',
        stargazers_count: 3,
        html_url: 'https://github.com/ada/arm',
      }),
    ).toEqual({ kind: 'repository', subtitle: 'Repository · ada/arm' });
    expect(
      describeFound({ mimeType: 'application/vnd.google-apps.spreadsheet', id: 'x' }, 'file'),
    ).toEqual({ kind: 'Google Sheet', subtitle: 'Google Sheet' });
    expect(describeFound({ object: 'database', id: 'abc-123' }, 'page')).toEqual({
      kind: 'database',
      subtitle: 'Database',
    });
    expect(
      describeFound({ identifier: 'ENG-4', status: { name: 'In Progress' } }, 'issue'),
    ).toEqual({
      kind: 'issue',
      subtitle: 'Issue ENG-4 · In Progress',
    });
  });

  it('reads who a signed-in account is from a "who am I" answer', () => {
    expect(identityFrom({ id: 42, login: 'ada', email: 'Ada@Lab.io' }, '')).toEqual({
      accountId: '42',
      email: 'ada@lab.io',
      emailVerified: null,
    });
    expect(
      identityFrom(null, JSON.stringify({ user: { id: 'u1', person: { email: 'b@x.io' } } })),
    ).toEqual({ accountId: 'u1', email: 'b@x.io', emailVerified: null });
    expect(identityFrom({ id: 'u2', email: 'c@x.io', email_verified: false }, '')).toMatchObject({
      emailVerified: false,
    });
    expect(identityFrom(null, 'You are Ada')).toBe(null);
    expect(identityFrom({ name: 'nobody' }, '')).toBe(null);
  });

  it('previews Google files, commits, repositories, Asana and Confluence; else fetch', () => {
    const at = (key: string, link: string, tools: ReturnType<typeof tool>[]) =>
      previewCallFor(catalogApp(key), 'https://x/mcp', link, tools);
    expect(
      at('google-drive', 'https://docs.google.com/document/d/1abcDEFghijk/edit', [
        tool('get_file_metadata'),
      ]),
    ).toEqual({
      tool: 'get_file_metadata',
      args: { fileId: '1abcDEFghijk', snippetVerbosity: 'BRIEF' },
    });
    expect(
      at('google-drive', 'https://drive.google.com/file/d/1abcDEFghijk/view', [
        tool('get_file_metadata'),
      ])?.args,
    ).toEqual({ fileId: '1abcDEFghijk', snippetVerbosity: 'BRIEF' });
    expect(
      at('github', 'https://github.com/ada/arm/commit/0a1b2c3d', [tool('get_commit')]),
    ).toEqual({
      tool: 'get_commit',
      args: { owner: 'ada', repo: 'arm', sha: '0a1b2c3d', include_diff: false },
    });
    expect(at('github', 'https://github.com/ada/arm', [tool('search_repositories')])).toEqual({
      tool: 'search_repositories',
      args: { query: 'repo:ada/arm', perPage: 1 },
    });
    expect(at('asana', 'https://app.asana.com/0/111/222', [tool('asana_get_task')])?.args).toEqual({
      task_id: '222',
    });
    expect(
      at('atlassian', 'https://lab.atlassian.net/wiki/spaces/ARM/pages/98765/Design', [
        tool('getConfluencePage'),
      ])?.args,
    ).toEqual({ cloudId: 'lab.atlassian.net', pageId: '98765' });
    // Any other link of the app's: its fetch, when it has one; never another app's link.
    expect(at('slack', 'https://lab.slack.com/archives/C1/p2', [tool('fetch')])).toEqual({
      tool: 'fetch',
      args: { id: 'https://lab.slack.com/archives/C1/p2' },
    });
    expect(at('slack', 'https://github.com/ada/arm/issues/1', [tool('fetch')])).toBe(null);
    expect(at('slack', 'https://lab.slack.com/archives/C1/p2', [tool('fetch', false)])).toBe(null);
  });

  it('previews a commit and a repository found by a search', () => {
    expect(
      previewFrom(
        { sha: '0a1b2c3d4e', commit: { message: 'Tune the gripper\n\nSofter fingers' } },
        '',
      ),
    ).toEqual({ title: '0a1b2c3: Tune the gripper', description: 'Softer fingers' });
    expect(
      previewFrom(
        { total_count: 1, items: [{ full_name: 'ada/arm', description: 'A robot arm' }] },
        '',
      ),
    ).toEqual({ title: 'ada/arm', description: 'A robot arm' });
    expect(
      previewFrom({ id: 'f', title: 'Gripper BOM', contentSnippet: 'Fingers: 2' }, ''),
    ).toEqual({ title: 'Gripper BOM', description: 'Fingers: 2' });
  });
});
