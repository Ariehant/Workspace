/**
 * Notion, page by page: pages found by `notion-search` → a page's child pages and
 * databases (from `notion-fetch`, whose Markdown names them as `<page url="…">` and
 * `<database url="…">`) → a database's rows (`notion-search` within its data source).
 */
import {
  jsonFromText,
  listOf,
  str,
  type BrowseAdapter,
  type BrowseEnv,
  type BrowseNode,
} from './types';

const CHILD = /<(page|database)\s+url="([^"]+)"[^>]*>([^<]*)<\/\1>/g;
const SOURCE = /<data-source\s+url="(collection:\/\/[^"]+)"/;

const isNotion = (url: string) =>
  /^https:\/\/(www\.)?notion\.so\//.test(url) || /\.notion\.site\//.test(url);

function found(e: Record<string, unknown>): BrowseNode | null {
  const url = str(e.url);
  const title = str(e.title) ?? 'Untitled';
  if (!url || !isNotion(url)) return null;
  const db = e.type === 'database' || e.object === 'database';
  return {
    n: db ? 'db' : 'page',
    d: { url },
    title,
    subtitle: db ? 'Database' : 'Page',
    type: db ? 'database' : 'page',
    url,
    drillable: true,
    taggable: true,
  };
}

async function search(env: BrowseEnv, args: Record<string, unknown>) {
  const { json, text } = await env.call('notion-search', args);
  return listOf(json ?? jsonFromText(text), ['results', 'pages'])
    .map(found)
    .filter((n): n is BrowseNode => n !== null);
}

export const notion: BrowseAdapter = {
  searches: ['root', 'db'],

  async roots(env, q) {
    if (!env.has('notion-search')) return [];
    return search(env, { query: q.trim() || ' ' });
  },

  async children(env, n, q) {
    if (!n.url || !env.has('notion-fetch')) return [];
    const { text } = await env.call('notion-fetch', { id: n.url });
    if (n.n === 'db') {
      const source = SOURCE.exec(text)?.[1];
      if (!source || !env.has('notion-search')) return [];
      return (await search(env, { query: q.trim() || ' ', data_source_url: source })).map(
        (row) => ({
          ...row,
          subtitle: 'Row',
          type: 'row',
        }),
      );
    }
    const out: BrowseNode[] = [];
    const seen = new Set<string>();
    for (const m of text.matchAll(CHILD)) {
      const [, kind, url, title] = m as unknown as [string, string, string, string];
      if (!isNotion(url) || seen.has(url)) continue;
      seen.add(url);
      out.push({
        n: kind === 'database' ? 'db' : 'page',
        d: { url },
        title: title.trim() || 'Untitled',
        subtitle: kind === 'database' ? 'Database' : 'Page',
        type: kind === 'database' ? 'database' : 'page',
        url,
        drillable: true,
        taggable: true,
      });
    }
    return out;
  },
};
