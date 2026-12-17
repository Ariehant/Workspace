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
 * Gmail and Outlook are mail apps (`mail`): their accounts show in the Inbox, each person may
 * connect several, and they're read and sent with the apps' own APIs rather than MCP.
 *
 * Addresses are the vendors' published ones, prefilled and editable (vendors move them).
 * Apps are shown with their logo where Simple Icons has one, else a coloured letter.
 */

import { INTEGRATION_ICONS, type IntegrationIcon } from './integration-icons';

export type { IntegrationIcon } from './integration-icons';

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
  /** Its logo, when there's one (else the letter). */
  icon?: IntegrationIcon;
  /**
   * Its MCP server; null when each workspace gives its own (another Workspace). A mail app's
   * is its mail API instead.
   */
  url: string | null;
  /**
   * A mail app (Gmail, Outlook): its accounts show in the Inbox, and a person may connect
   * several. It has no MCP server: the server reads and sends mail with the app's own API.
   */
  mail?: 'gmail' | 'outlook';
  signIn: IntegrationSignIn;
  /** `token`: the header it goes in, the word before it, and where people get one. */
  token?: { header: string; prefix: string; help: string };
  /** `oauth-client`: where an admin registers Workspace with the app. */
  clientHelp?: string;
  /** The vendor's page about its MCP server. */
  docs: string;
  /**
   * Where its links live (host names; `*.` for any subdomain): a link there is the app's, so
   * pasting one shows its preview, and a link no recipe reads is read with its `fetch`.
   */
  hosts: readonly string[];
  /**
   * Its tool Quick find searches with (when the app lists it), and the argument the words
   * go in. Without one, a read-only tool named `search` taking a `query` is used.
   */
  search?: SearchRecipe;
  /**
   * Link previews: a link of the app's (an issue, a page) read with one of its tools, when
   * the app lists that tool and it only reads. The first that applies is used.
   */
  previews?: PreviewRecipe[];
}

export interface SearchRecipe {
  tool: string;
  queryArg: string;
  /** The words as the tool wants them (a query language), when not as they are. */
  format?(words: string): string;
  /** A found thing's link, when the answer gives only its id. */
  itemUrl?(entry: Record<string, unknown>): string | null;
}

export interface PreviewRecipe {
  pattern: RegExp;
  tool: string;
  args(match: RegExpMatchArray, url: string): Record<string, unknown>;
}

const GITHUB_ISSUE = /^https:\/\/github\.com\/([\w.-]+)\/([\w.-]+)\/issues\/(\d+)(?:[/?#]|$)/;
const GITHUB_PULL = /^https:\/\/github\.com\/([\w.-]+)\/([\w.-]+)\/pull\/(\d+)(?:[/?#]|$)/;
const GITHUB_COMMIT =
  /^https:\/\/github\.com\/([\w.-]+)\/([\w.-]+)\/(?:pull\/\d+\/)?commits?\/([0-9a-f]{7,40})(?:[/?#]|$)/;
const GITHUB_REPO = /^https:\/\/github\.com\/([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?(?:[?#]|$)/;
/** A Google Docs, Sheets, Slides or Forms file, or a Drive file: its id. */
const GOOGLE_FILE =
  /^https:\/\/(?:docs\.google\.com\/(?:document|spreadsheets|presentation|forms|drawings)\/d\/|drive\.google\.com\/(?:file\/d\/|open\?id=))([\w-]{10,})/;
const ASANA_TASK =
  /^https:\/\/app\.asana\.com\/(?:0\/\d+\/(\d+)|1\/\d+\/(?:project\/\d+\/)?task\/(\d+))(?:[/?#]|$)/;
const CONFLUENCE_PAGE =
  /^https:\/\/([\w-]+\.atlassian\.net)\/wiki\/spaces\/[^/]+\/pages\/(\d+)(?:[/?#]|$)/;

const quoted = (words: string) => `'${words.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`;

const APPS: readonly CatalogApp[] = [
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
    hosts: ['github.com', 'gist.github.com'],
    search: { tool: 'search_issues', queryArg: 'query' },
    previews: [
      {
        pattern: GITHUB_ISSUE,
        tool: 'issue_read',
        args: (m) => ({ method: 'get', owner: m[1], repo: m[2], issue_number: Number(m[3]) }),
      },
      {
        pattern: GITHUB_ISSUE,
        tool: 'get_issue',
        args: (m) => ({ owner: m[1], repo: m[2], issue_number: Number(m[3]) }),
      },
      {
        pattern: GITHUB_PULL,
        tool: 'pull_request_read',
        args: (m) => ({ method: 'get', owner: m[1], repo: m[2], pullNumber: Number(m[3]) }),
      },
      {
        pattern: GITHUB_PULL,
        tool: 'get_pull_request',
        args: (m) => ({ owner: m[1], repo: m[2], pullNumber: Number(m[3]) }),
      },
      {
        pattern: GITHUB_COMMIT,
        tool: 'get_commit',
        args: (m) => ({ owner: m[1], repo: m[2], sha: m[3], include_diff: false }),
      },
      {
        pattern: GITHUB_REPO,
        tool: 'search_repositories',
        args: (m) => ({ query: `repo:${m[1]}/${m[2]}`, perPage: 1 }),
      },
    ],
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
    hosts: ['*.slack.com'],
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
    hosts: ['docs.google.com', 'drive.google.com'],
    search: {
      tool: 'search_files',
      queryArg: 'query',
      format: (words) => `fullText contains ${quoted(words)}`,
      itemUrl: (entry) =>
        typeof entry.id === 'string' && /^[\w-]{10,}$/.test(entry.id)
          ? `https://drive.google.com/open?id=${entry.id}`
          : null,
    },
    previews: [
      {
        pattern: GOOGLE_FILE,
        tool: 'get_file_metadata',
        args: (m) => ({ fileId: m[1], snippetVerbosity: 'BRIEF' }),
      },
    ],
  },
  {
    key: 'gmail',
    name: 'Gmail',
    description: 'Your mail in the Inbox: read, reply and send',
    color: 'red',
    letter: 'G',
    url: 'https://gmail.googleapis.com',
    signIn: 'oauth-client',
    mail: 'gmail',
    clientHelp:
      'In Google Cloud, turn on the Gmail API, create an OAuth client (a web application) with the redirect address below, and paste its client ID and secret.',
    docs: 'https://developers.google.com/workspace/gmail/api/guides',
    hosts: [],
  },
  {
    key: 'outlook',
    name: 'Outlook',
    description: 'Outlook.com and Microsoft 365 mail in the Inbox',
    color: 'blue',
    letter: 'O',
    url: 'https://graph.microsoft.com',
    signIn: 'oauth-client',
    mail: 'outlook',
    clientHelp:
      'In Microsoft Entra (App registrations), register an app for any organization’s accounts and personal Microsoft accounts, add the redirect address below as a Web redirect, make a client secret, and paste the application (client) ID and the secret.',
    docs: 'https://learn.microsoft.com/graph/outlook-mail-concept-overview',
    hosts: [],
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
    hosts: ['linear.app'],
    search: { tool: 'list_issues', queryArg: 'query' },
    previews: [
      {
        pattern: /^https:\/\/linear\.app\/[\w-]+\/issue\/([A-Za-z0-9]+-\d+)(?:[/?#]|$)/,
        tool: 'get_issue',
        args: (m) => ({ id: m[1] }),
      },
    ],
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
    hosts: ['notion.so', 'www.notion.so', '*.notion.site'],
    search: { tool: 'notion-search', queryArg: 'query' },
    previews: [
      {
        pattern: /^https:\/\/(?:www\.)?notion\.(?:so|site)\/./,
        tool: 'fetch',
        args: (_m, url) => ({ id: url }),
      },
      {
        pattern: /^https:\/\/(?:[\w-]+\.)?notion\.(?:so|site)\/./,
        tool: 'notion-fetch',
        args: (_m, url) => ({ id: url }),
      },
    ],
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
    hosts: ['*.atlassian.net'],
    previews: [
      {
        pattern: /^https:\/\/([\w-]+\.atlassian\.net)\/browse\/([A-Z][A-Z0-9]+-\d+)(?:[/?#]|$)/,
        tool: 'getJiraIssue',
        args: (m) => ({ cloudId: m[1], issueIdOrKey: m[2] }),
      },
      {
        pattern: CONFLUENCE_PAGE,
        tool: 'getConfluencePage',
        args: (m) => ({ cloudId: m[1], pageId: m[2] }),
      },
    ],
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
    hosts: ['app.asana.com'],
    previews: [
      {
        pattern: ASANA_TASK,
        tool: 'asana_get_task',
        args: (m) => ({ task_id: m[1] ?? m[2] }),
      },
      { pattern: ASANA_TASK, tool: 'get_task', args: (m) => ({ task_id: m[1] ?? m[2] }) },
    ],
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
    hosts: ['*.sentry.io'],
    previews: [
      {
        pattern: /^https:\/\/[\w-]+\.sentry\.io\/issues\/\d+/,
        tool: 'get_issue_details',
        args: (_m, url) => ({ issueUrl: url }),
      },
    ],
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
    // Its server's own address, which each workspace gives.
    hosts: [],
  },
];

export const INTEGRATION_CATALOG: readonly CatalogApp[] = APPS.map((app) =>
  INTEGRATION_ICONS[app.key] ? { ...app, icon: INTEGRATION_ICONS[app.key] } : app,
);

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
): SearchRecipe | null {
  const on = tools.filter((t) => !disabled.includes(t.name));
  if (app?.search && on.some((t) => t.name === app.search!.tool && t.readOnly)) return app.search;
  const generic = on.find((t) => t.name === 'search' && t.readOnly);
  const query = (generic?.inputSchema.properties as Record<string, { type?: unknown }> | undefined)
    ?.query;
  return generic && (query?.type ?? 'string') === 'string'
    ? { tool: 'search', queryArg: 'query' }
    : null;
}

/** The arguments a search tool is called with, for these words. */
export const searchArgs = (how: SearchRecipe, words: string): Record<string, unknown> => ({
  [how.queryArg]: how.format ? how.format(words) : words,
});

/** Does a link's host belong to these host names (`*.` for any subdomain)? */
export function linkOnHosts(link: string, hosts: readonly string[]): boolean {
  let host: string;
  try {
    const url = new URL(link);
    if (url.protocol !== 'https:') return false;
    host = url.hostname.toLowerCase();
  } catch {
    return false;
  }
  return hosts.some((h) =>
    h.startsWith('*.') ? host.endsWith(h.slice(1)) && host.length > h.length - 1 : host === h,
  );
}

/** The directory app a link belongs to (a GitHub issue, a Google Doc…), if any. */
export const catalogAppForLink = (link: string): CatalogApp | null =>
  INTEGRATION_CATALOG.find((a) => linkOnHosts(link, a.hosts)) ?? null;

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

/** The list in an answer: itself, or under `results`, `items`, `issues`, `files`… */
function listIn(value: unknown, depth = 0): unknown[] | null {
  if (Array.isArray(value)) return value;
  if (!value || typeof value !== 'object' || depth > 2) return null;
  const o = value as Record<string, unknown>;
  for (const key of ['results', 'items', 'issues', 'pages', 'files', 'tasks', 'data', 'nodes']) {
    const found = listIn(o[key], depth + 1);
    if (found) return found;
  }
  return null;
}

/**
 * What a search tool found, from its structured answer or its text (JSON), as titles,
 * links and snippets. Answers it can't read give nothing.
 */
export function foundItems(
  structured: unknown,
  text: string,
  limit = 8,
  itemUrl?: SearchRecipe['itemUrl'],
): FoundItem[] {
  const list = listIn(structured) ?? listIn(parseJson(text)) ?? [];
  const items: FoundItem[] = [];
  for (const entry of list) {
    if (!entry || typeof entry !== 'object') continue;
    const e = entry as Record<string, unknown>;
    const title = str(e.title) ?? str(e.name) ?? str(e.identifier) ?? str(e.key) ?? str(e.summary);
    if (!title) continue;
    const url =
      str(e.url) ??
      str(e.html_url) ??
      str(e.link) ??
      str(e.webUrl) ??
      str(e.webViewLink) ??
      str(e.viewUrl) ??
      str(e.permalink) ??
      itemUrl?.(e) ??
      null;
    const snippet =
      str(e.snippet) ?? str(e.contentSnippet) ?? str(e.text) ?? str(e.description) ?? str(e.body);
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

/** A Workspace page's link (`…/w/<workspace>#page=<id>`): its page id. */
const WORKSPACE_PAGE = /\/w\/[0-9a-f-]{36}#page=([\w-]{1,128})$/;

/**
 * How an app reads a link for its preview: a directory recipe whose tool it lists (only
 * reading, and on); or, for a link to the app's own server that's a Workspace page, its
 * `fetch`. Null when it can't.
 */
export function previewCallFor(
  app: CatalogApp | null,
  serverUrl: string,
  link: string,
  tools: readonly ToolSummary[],
  disabled: readonly string[] = [],
): { tool: string; args: Record<string, unknown> } | null {
  const reads = (name: string) =>
    tools.some((t) => t.name === name && t.readOnly) && !disabled.includes(name);
  for (const recipe of app?.previews ?? []) {
    const match = link.match(recipe.pattern);
    if (match && reads(recipe.tool)) return { tool: recipe.tool, args: recipe.args(match, link) };
  }
  // A link of the app's that no recipe reads: its `fetch`, which takes a link (ChatGPT's
  // convention, which Notion's and others' servers follow).
  if (app && linkOnHosts(link, app.hosts) && reads('fetch')) {
    return { tool: 'fetch', args: { id: link } };
  }
  let sameServer: boolean;
  try {
    sameServer = new URL(link).origin === new URL(serverUrl).origin;
  } catch {
    return null;
  }
  const page = sameServer ? link.match(WORKSPACE_PAGE) : null;
  return page && reads('fetch') ? { tool: 'fetch', args: { id: page[1] } } : null;
}

const plain = (markdown: string) =>
  markdown
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/[*_`>]/g, '')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();

/**
 * A link's preview from what a tool read (an issue, a page): its title (with its key, as
 * "ENG-12: …") and a line of its text. Null when there's no title in it.
 */
export function previewFrom(
  structured: unknown,
  text: string,
): { title: string; description: string } | null {
  let value = structured ?? parseJson(text);
  // A search for the one thing (a repository): its first result, when the answer itself
  // names nothing.
  const own = (v: unknown) =>
    !!v &&
    typeof v === 'object' &&
    ['title', 'name', 'full_name', 'key', 'identifier', 'commit', 'fields'].some(
      (k) => k in (v as Record<string, unknown>),
    );
  const list = value && typeof value === 'object' && !own(value) ? listIn(value) : null;
  if (list?.[0] && typeof list[0] === 'object') value = list[0];
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    const o = value as Record<string, unknown>;
    const fields = (o.fields && typeof o.fields === 'object' ? o.fields : {}) as Record<
      string,
      unknown
    >;
    // A commit: the first line of its message, then the rest.
    const message = str((o.commit as Record<string, unknown> | undefined)?.message);
    const [subject, ...rest] = message?.split('\n') ?? [];
    const name =
      str(o.title) ?? str(fields.summary) ?? str(o.full_name) ?? str(o.name) ?? str(subject);
    const key =
      str(o.identifier) ?? str(o.key) ?? (subject ? str(o.sha)?.slice(0, 7) : null) ?? null;
    const title = name && key && !name.includes(key) ? `${key}: ${name}` : (name ?? key);
    if (title) {
      const body =
        str(o.description) ??
        str(o.body) ??
        str(o.text) ??
        str(o.snippet) ??
        str(o.contentSnippet) ??
        str(fields.description) ??
        str(rest.join(' ')) ??
        '';
      let description = plain(body);
      if (description.startsWith(title)) description = description.slice(title.length).trim();
      else if (name && description.startsWith(name))
        description = description.slice(name.length).trim();
      return { title: title.slice(0, 300), description: description.slice(0, 300) };
    }
  }
  const lines = text
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);
  if (!lines[0] || value !== undefined) return null;
  return {
    title: plain(lines[0]).slice(0, 300),
    description: plain(lines.slice(1).join(' ')).slice(0, 300),
  };
}
