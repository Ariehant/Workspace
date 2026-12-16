/**
 * The Integrations directory: apps a workspace can turn on, each with its MCP server, as
 * ChatGPT's and Claude's connectors list them. Each person then connects their own account.
 *
 * How an app signs in decides what its admins and people do:
 * - `oauth`: the app's own sign-in; Workspace registers itself with the app (dynamic client
 *   registration), so turning it on is one click.
 * - `oauth-client`: the app's own sign-in, but the app doesn't let clients register
 *   themselves: an admin registers Workspace with it once (a client ID and secret).
 * - `token`: each person pastes a token of their own (sent in a header).
 *
 * Addresses are the vendors' published ones, prefilled and editable (vendors move them).
 * Apps are shown with a coloured letter, not their logos.
 */

export type IntegrationSignIn = 'oauth' | 'oauth-client' | 'token';

/** The colours an app's tile can have (the same names as select options' colours). */
export type IntegrationColor =
  'gray' | 'brown' | 'orange' | 'yellow' | 'green' | 'blue' | 'purple' | 'pink' | 'red';

export interface CatalogApp {
  key: string;
  name: string;
  /** What connecting it gives, in a few words. */
  description: string;
  color: IntegrationColor;
  letter: string;
  /** Its MCP server; null when each workspace gives its own (another Workspace). */
  url: string | null;
  signIn: IntegrationSignIn;
  /** `token`: the header it goes in, the word before it, and where people get one. */
  token?: { header: string; prefix: string; help: string };
  /** `oauth-client`: where an admin registers Workspace with the app. */
  clientHelp?: string;
  /** The vendor's page about its MCP server. */
  docs: string;
  /**
   * Its tool Quick find searches with (when the app lists it), and the argument the words
   * go in. Without one, a read-only tool named `search` taking a `query` is used.
   */
  search?: { tool: string; queryArg: string };
}

export const INTEGRATION_CATALOG: readonly CatalogApp[] = [
  {
    key: 'github',
    name: 'GitHub',
    description: 'Issues, pull requests and code',
    color: 'gray',
    letter: 'G',
    url: 'https://api.githubcopilot.com/mcp/',
    signIn: 'token',
    token: {
      header: 'Authorization',
      prefix: 'Bearer ',
      help: 'A personal access token: GitHub → Settings → Developer settings → Personal access tokens.',
    },
    docs: 'https://github.com/github/github-mcp-server',
    search: { tool: 'search_issues', queryArg: 'query' },
  },
  {
    key: 'slack',
    name: 'Slack',
    description: 'Messages, channels and people',
    color: 'purple',
    letter: 'S',
    url: 'https://mcp.slack.com/mcp',
    signIn: 'oauth-client',
    clientHelp:
      'Create a Slack app (api.slack.com/apps), add the redirect address below under OAuth & Permissions, and paste its client ID and secret.',
    docs: 'https://docs.slack.dev/ai/slack-mcp-server/',
  },
  {
    key: 'google-drive',
    name: 'Google Drive',
    description: 'Docs, Sheets, Slides and files',
    color: 'green',
    letter: 'D',
    url: 'https://drivemcp.googleapis.com/mcp/v1',
    signIn: 'oauth-client',
    clientHelp:
      'In Google Cloud, create an OAuth client (a web application) with the redirect address below, and paste its client ID and secret.',
    docs: 'https://developers.google.com/workspace/drive/api/guides/configure-mcp-server',
  },
  {
    key: 'linear',
    name: 'Linear',
    description: 'Issues, projects and cycles',
    color: 'blue',
    letter: 'L',
    url: 'https://mcp.linear.app/mcp',
    signIn: 'oauth',
    docs: 'https://linear.app/docs/mcp',
    search: { tool: 'list_issues', queryArg: 'query' },
  },
  {
    key: 'notion',
    name: 'Notion',
    description: 'Pages and databases',
    color: 'gray',
    letter: 'N',
    url: 'https://mcp.notion.com/mcp',
    signIn: 'oauth',
    docs: 'https://developers.notion.com/docs/mcp',
  },
  {
    key: 'atlassian',
    name: 'Jira & Confluence',
    description: 'Jira issues and Confluence pages',
    color: 'blue',
    letter: 'J',
    url: 'https://mcp.atlassian.com/v1/mcp',
    signIn: 'oauth',
    docs: 'https://support.atlassian.com/rovo/docs/getting-started-with-the-atlassian-remote-mcp-server/',
  },
  {
    key: 'asana',
    name: 'Asana',
    description: 'Tasks and projects',
    color: 'pink',
    letter: 'A',
    url: 'https://mcp.asana.com/v2/mcp',
    signIn: 'oauth',
    docs: 'https://developers.asana.com/docs/using-asanas-mcp-server',
  },
  {
    key: 'sentry',
    name: 'Sentry',
    description: 'Errors and issues',
    color: 'purple',
    letter: 'S',
    url: 'https://mcp.sentry.dev/mcp',
    signIn: 'oauth',
    docs: 'https://docs.sentry.io/product/sentry-mcp/',
  },
  {
    key: 'workspace',
    name: 'Another Workspace',
    description: 'Pages from another Workspace server',
    color: 'orange',
    letter: 'W',
    url: null,
    signIn: 'oauth',
    docs: 'https://modelcontextprotocol.io/',
  },
];

export const catalogApp = (key: string | null | undefined): CatalogApp | null =>
  INTEGRATION_CATALOG.find((a) => a.key === key) ?? null;

/** How the server keeps an app's sign-in: OAuth, or a header each person fills. */
export const storedAuth = (app: CatalogApp): 'oauth' | 'header' =>
  app.signIn === 'token' ? 'header' : 'oauth';

/** A token as it goes in the header: with the app's word before it (once). */
export function tokenHeaderValue(app: CatalogApp | null, token: string): string {
  const t = token.trim();
  const prefix = app?.token?.prefix ?? '';
  return prefix && !t.toLowerCase().startsWith(prefix.toLowerCase()) ? `${prefix}${t}` : t;
}

/** A tool as the server lists it (enough to choose one). */
export interface ToolSummary {
  name: string;
  readOnly: boolean;
  inputSchema: Record<string, unknown>;
}

/**
 * The tool Quick find searches an app with: its directory recipe (when the app lists that
 * tool), else a read-only `search` tool taking a string `query` (ChatGPT's convention, which
 * Workspace's own `/mcp` follows). Null when it has none (or it's turned off).
 */
export function searchToolFor(
  app: CatalogApp | null,
  tools: readonly ToolSummary[],
  disabled: readonly string[] = [],
): { tool: string; queryArg: string } | null {
  const on = tools.filter((t) => !disabled.includes(t.name));
  if (app?.search && on.some((t) => t.name === app.search!.tool)) return app.search;
  const generic = on.find((t) => t.name === 'search' && t.readOnly);
  const query = (generic?.inputSchema.properties as Record<string, { type?: unknown }> | undefined)
    ?.query;
  return generic && (query?.type ?? 'string') === 'string'
    ? { tool: 'search', queryArg: 'query' }
    : null;
}

/** One thing an app's search found. */
export interface FoundItem {
  title: string;
  url: string | null;
  snippet: string | null;
}

const str = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : null);

function parseJson(text: string): unknown {
  const t = text.trim();
  if (!t.startsWith('{') && !t.startsWith('[')) return undefined;
  try {
    return JSON.parse(t);
  } catch {
    return undefined;
  }
}

/** The list in an answer: itself, or under `results`, `items`, `issues`, `data`, `nodes`. */
function listIn(value: unknown, depth = 0): unknown[] | null {
  if (Array.isArray(value)) return value;
  if (!value || typeof value !== 'object' || depth > 2) return null;
  const o = value as Record<string, unknown>;
  for (const key of ['results', 'items', 'issues', 'pages', 'data', 'nodes']) {
    const found = listIn(o[key], depth + 1);
    if (found) return found;
  }
  return null;
}

/**
 * What a search tool found, from its structured answer or its text (JSON), as titles,
 * links and snippets. Answers it can't read give nothing.
 */
export function foundItems(structured: unknown, text: string, limit = 8): FoundItem[] {
  const list = listIn(structured) ?? listIn(parseJson(text)) ?? [];
  const items: FoundItem[] = [];
  for (const entry of list) {
    if (!entry || typeof entry !== 'object') continue;
    const e = entry as Record<string, unknown>;
    const title = str(e.title) ?? str(e.name) ?? str(e.identifier) ?? str(e.key) ?? str(e.summary);
    if (!title) continue;
    const url = str(e.url) ?? str(e.html_url) ?? str(e.link) ?? str(e.webUrl);
    const snippet = str(e.snippet) ?? str(e.text) ?? str(e.description) ?? str(e.body);
    items.push({
      title: title.slice(0, 300),
      url: url && /^https?:\/\//i.test(url) ? url : null,
      snippet: snippet ? snippet.replace(/\s+/g, ' ').slice(0, 200) : null,
    });
    if (items.length >= limit) break;
  }
  return items;
}

const escapeLink = (text: string) => text.replace(/([[\]])/g, '\\$1');

/**
 * A tool's answer as Markdown for a page: a list of what it found (titles linked), else its
 * JSON in a code block, else its text as it is.
 */
export function answerMarkdown(structured: unknown, text: string): string {
  const found = foundItems(structured, text, 50);
  if (found.length > 0) {
    return found
      .map((f) => {
        const title = f.url ? `[${escapeLink(f.title)}](${f.url})` : escapeLink(f.title);
        return `- ${title}${f.snippet ? ` — ${f.snippet}` : ''}`;
      })
      .join('\n');
  }
  const json = text.trim() ? parseJson(text) : structured;
  if (json !== undefined && json !== null) {
    return '```json\n' + JSON.stringify(json, null, 2).slice(0, 20_000) + '\n```';
  }
  return text.trim();
}
