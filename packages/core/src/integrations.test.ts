import { describe, expect, it } from 'vitest';
import {
  INTEGRATION_CATALOG,
  answerMarkdown,
  catalogApp,
  foundItems,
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

  it('puts the word before a token once', () => {
    const github = catalogApp('github');
    expect(tokenHeaderValue(github, ' ghp_1 ')).toBe('Bearer ghp_1');
    expect(tokenHeaderValue(github, 'bearer ghp_1')).toBe('bearer ghp_1');
    expect(tokenHeaderValue(null, 'k-1')).toBe('k-1');
  });

  it('finds the tool to search with: the recipe, else a read-only search(query)', () => {
    const github = catalogApp('github');
    expect(searchToolFor(github, [tool('search_issues', false), tool('search')])).toEqual({
      tool: 'search_issues',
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
});
