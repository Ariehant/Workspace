import { describe, expect, it } from 'vitest';
import {
  INTEGRATION_CATALOG,
  answerMarkdown,
  catalogApp,
  foundItems,
  previewCallFor,
  previewFrom,
  searchToolFor,
  tokenHeaderValue,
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

  it('has logos where Simple Icons has one, and the letter otherwise', () => {
    for (const app of INTEGRATION_CATALOG) {
      if (!app.icon) continue;
      expect(app.icon.hex).toMatch(/^#[0-9A-F]{6}$/i);
      expect(app.icon.path).toMatch(/^M[\d.\s,-]/);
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
    });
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
    ).toEqual([{ title: 'Robots', url: 'https://w/p1', snippet: 'Arms' }]);
    // GitHub's search_issues: JSON text with items.
    const github = JSON.stringify({
      total_count: 1,
      items: [
        { title: 'Gripper slips', html_url: 'https://github.com/x/y/issues/2', body: 'It\n slips' },
      ],
    });
    expect(foundItems(null, github)).toEqual([
      { title: 'Gripper slips', url: 'https://github.com/x/y/issues/2', snippet: 'It slips' },
    ]);
    // A bare list; a link that isn't http is dropped; plain text gives nothing.
    expect(foundItems(null, '[{"identifier":"ENG-1","url":"javascript:alert(1)"}]')).toEqual([
      { title: 'ENG-1', url: null, snippet: null },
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
});
