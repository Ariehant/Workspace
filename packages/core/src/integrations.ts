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
