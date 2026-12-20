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
 * An app with `builtin` can also sign in with no setup at all: the server knows a client the
 * maintainers registered with the app (an installed-app client, redirected to a loopback
 * address), so people just sign in with their browser. The ways above stay as "Bring your own
 * OAuth app" for self-hosted servers that want their own.
 *
 * Gmail and Outlook are mail apps (`mail`): their accounts show in the Inbox, each person may
 * connect several, and they're read and sent with the apps' own APIs rather than MCP.
 *
 * Addresses are the vendors' published ones, prefilled and editable (vendors move them).
 * Apps are shown with their logo where Simple Icons has one, else a coloured letter.
 */

import { INTEGRATION_ICONS, type IntegrationIcon } from './integration-icons';

export type { IntegrationIcon } from './integration-icons';

/**
 * How people sign in: the app's own OAuth (`oauth`), OAuth with a client an admin
 * registered (`oauth-client`), a token they paste (`token`), or only the server's built-in
 * client (`builtin`: an app the server talks to itself, Microsoft 365's).
 */
export type IntegrationSignIn = 'oauth' | 'oauth-client' | 'token' | 'builtin';

/** The providers the server may have a built-in (maintainer-registered) client for. */
export type BuiltinProvider = 'google' | 'microsoft' | 'github';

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
  /**
   * The provider whose built-in client signs people in with no setup (when the server has
   * one), and the scopes asked for: only what the app's features need.
   */
  builtin?: { provider: BuiltinProvider; scopes: readonly string[] };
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
  /** More searches run with it (GitHub: repositories as well as issues). */
  alsoSearch?: SearchRecipe[];
  /** What a found thing is, when its answer doesn't say ("page", "issue"). */
  kind?: string;
  /**
   * Who the signed-in account is, read with one of its tools (the first it lists that only
   * reads): its id and email, for apps whose sign-in doesn't say.
   */
  identity?: { tool: string; args: Record<string, unknown> }[];
  /**
   * Link previews: a link of the app's (an issue, a page) read with one of its tools, when
   * the app lists that tool and it only reads. The first that applies is used.
   */
  previews?: PreviewRecipe[];
  /**
   * Drill-down, for an app the server has no code of its own for: its levels, or hints for
   * the generic drill-down (which works from any app's tools and their arguments).
   */
  browse?: BrowseRecipe;
  /** The family it's listed under in the directory. */
  suite?: IntegrationSuite;
  /**
   * An app the server talks to with the vendor's own API (as its tools, in the server
   * itself) instead of an MCP server: Microsoft 365's apps, over Microsoft Graph.
   */
  native?: NativeApp;
}

export type IntegrationSuite = 'google-workspace' | 'microsoft-365';

export const SUITE_NAMES: Record<IntegrationSuite, string> = {
  'google-workspace': 'Google Workspace',
  'microsoft-365': 'Microsoft 365',
};

export type NativeApp =
  'onedrive' | 'sharepoint' | 'teams' | 'outlook-calendar' | 'todo' | 'onenote';

/**
 * One level of an app's drill-down: the tool that lists it and what it lists. Arguments
 * are templates: `$<kind>.<field>` is a field of a thing opened above (`$site.id`, a
 * project's `$project.key`), `$q` the words typed (left out when none), `$now` the time now.
 * A level whose tool the app doesn't list (or that's off), or whose arguments can't be
 * filled, isn't shown.
 */
export interface BrowseLevel {
  /** What it lists, as a category ("Issues"). */
  label: string;
  /** The tool, or several to try in order (the first the app lists that only reads). */
  tools: readonly string[];
  args?: Record<string, unknown>;
  /** What one listed thing is ("team"): names its fields for the levels under it. */
  kind: string;
  /** The key the list is under in the answer, when it has several. */
  list?: readonly string[];
  /** Field names (dotted for nested ones) for a thing's title, line and link. */
  title?: readonly string[];
  subtitle?: readonly string[];
  url?: readonly string[];
  /** A thing's link when the answer has none (a template). */
  link?: string;
  /** Only things whose field has this value can be opened (`{ field: '.tag', is: 'folder' }`). */
  openWhen?: { field: string; is: string };
  /** What is under each thing (several are shown as categories, one directly). */
  children?: readonly BrowseLevel[];
  /**
   * Things of the same kind inside each thing (pages inside pages), listed by this tool and
   * shown like this level, as deep as they go.
   */
  recurse?: { label: string; tools: readonly string[]; args: Record<string, unknown> };
  /** How to read one thing (for AI context and previews). */
  read?: { tools: readonly string[]; args: Record<string, unknown> };
}

export interface BrowseRecipe {
  /** The app's levels, from its first. */
  levels?: readonly BrowseLevel[];
  /** For the generic drill-down: the tools whose lists are its first level, in order. */
  roots?: readonly string[];
  /** For the generic drill-down: a tool's list called something better than its name. */
  labels?: Readonly<Record<string, string>>;
}

export interface SearchRecipe {
  tool: string;
  queryArg: string;
  /** The words as the tool wants them (a query language), when not as they are. */
  format?(words: string): string;
  /** A found thing's link, when the answer gives only its id. */
  itemUrl?(entry: Record<string, unknown>): string | null;
  /** What it finds ("issue", "repository"), when its answers don't say. */
  kind?: string;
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

/** Confluence pages, and the pages under them as deep as they go. */
const confluencePages = (
  label: string,
  tool: string,
  args: Record<string, unknown>,
): BrowseLevel => ({
  label,
  tools: [tool],
  args,
  kind: 'page',
  list: ['results', 'pages', 'values'],
  link: '$site.url/wiki/pages/viewpage.action?pageId=$page.id',
  read: { tools: ['getConfluencePage'], args: { cloudId: '$site.id', pageId: '$page.id' } },
  recurse: {
    label: 'Pages inside',
    tools: ['getConfluencePageDescendants'],
    args: { cloudId: '$site.id', pageId: '$page.id' },
  },
});

/** Google Workspace: its own MCP server per app, signed in with Google, read only. */
const google = (...scopes: string[]) => ({
  provider: 'google' as const,
  scopes: ['openid', 'email', ...scopes.map((s) => `https://www.googleapis.com/auth/${s}`)],
});
const GOOGLE_CLIENT_HELP =
  'In Google Cloud, create an OAuth client (a web application) with the redirect address below, and paste its client ID and secret. Turn on the app’s MCP service in the same project.';
const GOOGLE_MCP_DOCS = 'https://developers.google.com/workspace/guides/configure-mcp-servers';
const GOOGLE_DOC = /^https:\/\/docs\.google\.com\/document\/d\/([\w-]{10,})/;
const GOOGLE_SHEET = /^https:\/\/docs\.google\.com\/spreadsheets\/d\/([\w-]{10,})/;
const GOOGLE_SLIDES = /^https:\/\/docs\.google\.com\/presentation\/d\/([\w-]{10,})/;

const GOOGLE_APPS: readonly CatalogApp[] = [
  {
    key: 'google-docs',
    name: 'Google Docs',
    description: 'Documents, listed with Google Drive',
    color: 'blue',
    letter: 'D',
    url: 'https://docsmcp.googleapis.com/mcp/v1',
    signIn: 'oauth-client',
    builtin: google('documents.readonly'),
    clientHelp: GOOGLE_CLIENT_HELP,
    suite: 'google-workspace',
    docs: GOOGLE_MCP_DOCS,
    hosts: ['docs.google.com'],
    kind: 'Google Doc',
    previews: [{ pattern: GOOGLE_DOC, tool: 'read_doc', args: (m) => ({ documentId: m[1] }) }],
  },
  {
    key: 'google-sheets',
    name: 'Google Sheets',
    description: 'Spreadsheets, their sheets and values',
    color: 'green',
    letter: 'S',
    url: 'https://sheetsmcp.googleapis.com/mcp/v1',
    signIn: 'oauth-client',
    builtin: google('spreadsheets.readonly'),
    clientHelp: GOOGLE_CLIENT_HELP,
    suite: 'google-workspace',
    docs: GOOGLE_MCP_DOCS,
    hosts: ['docs.google.com'],
    kind: 'Google Sheet',
    previews: [
      {
        pattern: GOOGLE_SHEET,
        tool: 'get_spreadsheet',
        args: (m) => ({ spreadsheetId: m[1], fields: ['properties', 'sheets.properties'] }),
      },
    ],
  },
  {
    key: 'google-slides',
    name: 'Google Slides',
    description: 'Presentations and their slides',
    color: 'yellow',
    letter: 'S',
    url: 'https://slidesmcp.googleapis.com/mcp/v1',
    signIn: 'oauth-client',
    builtin: google('presentations.readonly'),
    clientHelp: GOOGLE_CLIENT_HELP,
    suite: 'google-workspace',
    docs: GOOGLE_MCP_DOCS,
    hosts: ['docs.google.com'],
    kind: 'Google Slides',
    previews: [
      {
        pattern: GOOGLE_SLIDES,
        tool: 'read_presentation',
        args: (m) => ({ presentationId: m[1] }),
      },
    ],
  },
  {
    key: 'google-calendar',
    name: 'Google Calendar',
    description: 'Your calendars and upcoming events',
    color: 'blue',
    letter: 'C',
    url: 'https://calendarmcp.googleapis.com/mcp/v1',
    signIn: 'oauth-client',
    builtin: google('calendar.readonly'),
    clientHelp: GOOGLE_CLIENT_HELP,
    suite: 'google-workspace',
    docs: GOOGLE_MCP_DOCS,
    hosts: ['calendar.google.com'],
    kind: 'event',
    browse: {
      levels: [
        {
          label: 'Calendars',
          tools: ['list_calendars'],
          kind: 'calendar',
          list: ['calendars'],
          title: ['summary'],
          children: [
            {
              label: 'Upcoming',
              tools: ['list_events'],
              args: {
                calendarId: '$calendar.id',
                startTime: '$now',
                orderBy: 'startTime',
                pageSize: 50,
                fullText: '$q',
              },
              kind: 'event',
              list: ['events'],
              title: ['summary'],
              subtitle: ['start.dateTime', 'start.date', 'location'],
              url: ['htmlLink'],
              read: {
                tools: ['get_event'],
                args: { calendarId: '$calendar.id', eventId: '$event.id' },
              },
            },
          ],
        },
      ],
    },
  },
  {
    key: 'google-chat',
    name: 'Google Chat',
    description: 'Spaces, group chats and messages',
    color: 'green',
    letter: 'C',
    url: 'https://chatmcp.googleapis.com/mcp/v1',
    signIn: 'oauth-client',
    builtin: google('chat.spaces.readonly', 'chat.messages.readonly'),
    clientHelp: GOOGLE_CLIENT_HELP,
    suite: 'google-workspace',
    docs: GOOGLE_MCP_DOCS,
    hosts: ['chat.google.com'],
    kind: 'message',
    browse: {
      levels: [
        {
          label: 'Conversations',
          tools: ['search_conversations'],
          args: { spaceNameQuery: '$q', pageSize: 50 },
          kind: 'conversation',
          list: ['conversations'],
          title: ['displayName'],
          subtitle: ['conversationType'],
          children: [
            {
              label: 'Messages',
              tools: ['list_messages'],
              args: { conversationId: '$conversation.conversationId', pageSize: 50 },
              kind: 'message',
              list: ['messages'],
              title: ['plaintextBody'],
              subtitle: ['sender.displayName', 'createTime'],
            },
          ],
        },
      ],
    },
  },
  {
    key: 'google-tasks',
    name: 'Google Tasks',
    description: 'Your task lists and tasks',
    color: 'blue',
    letter: 'T',
    url: 'https://tasksmcp.googleapis.com/mcp/v1',
    signIn: 'oauth-client',
    builtin: google('tasks.readonly'),
    clientHelp: GOOGLE_CLIENT_HELP,
    suite: 'google-workspace',
    docs: GOOGLE_MCP_DOCS,
    hosts: ['tasks.google.com'],
    kind: 'task',
    browse: {
      levels: [
        {
          label: 'Lists',
          tools: ['list_task_lists'],
          kind: 'list',
          list: ['taskLists'],
          children: [
            {
              label: 'Tasks',
              tools: ['list_tasks'],
              args: { filter: { taskListId: '$list.id' }, pageSize: 50 },
              kind: 'task',
              list: ['tasks'],
              subtitle: ['deadlineDate'],
              url: ['link'],
            },
          ],
        },
      ],
    },
  },
];

/** More apps over their vendors' remote MCP servers; the generic drill-down covers them. */
const MORE_APPS: readonly CatalogApp[] = [
  {
    key: 'gitlab',
    name: 'GitLab',
    description: 'Projects, issues and merge requests',
    color: 'orange',
    letter: 'G',
    url: 'https://gitlab.com/api/v4/mcp',
    signIn: 'oauth',
    docs: 'https://docs.gitlab.com/user/model_context_protocol/mcp_server/',
    hosts: ['gitlab.com'],
    kind: 'issue',
  },
  {
    key: 'huggingface',
    name: 'Hugging Face',
    description: 'Models, datasets, Spaces and papers',
    color: 'yellow',
    letter: 'H',
    url: 'https://huggingface.co/mcp',
    signIn: 'token',
    token: {
      header: 'Authorization',
      prefix: 'Bearer',
      help: 'Make a read token at huggingface.co/settings/tokens and paste it.',
    },
    docs: 'https://huggingface.co/docs/hub/hf-mcp-server',
    hosts: ['huggingface.co', 'hf.co'],
    kind: 'model',
  },
  {
    key: 'dropbox',
    name: 'Dropbox',
    description: 'Your files and folders',
    color: 'blue',
    letter: 'D',
    url: 'https://mcp.dropbox.com/mcp',
    signIn: 'oauth',
    docs: 'https://help.dropbox.com/integrations/connect-dropbox-mcp-server',
    hosts: ['www.dropbox.com', 'dropbox.com'],
    kind: 'file',
    browse: {
      levels: [
        {
          label: 'Files',
          tools: ['list_folder'],
          args: { path: '' },
          kind: 'file',
          list: ['entries'],
          title: ['name'],
          subtitle: ['.tag'],
          openWhen: { field: '.tag', is: 'folder' },
          recurse: { label: 'Inside', tools: ['list_folder'], args: { path: '$file.path_lower' } },
        },
      ],
    },
  },
  {
    key: 'box',
    name: 'Box',
    description: 'Files, folders and Box notes',
    color: 'blue',
    letter: 'B',
    url: 'https://mcp.box.com',
    signIn: 'oauth-client',
    clientHelp:
      'In the Box Developer Console, create an OAuth 2.0 app with the redirect address below, and paste its client ID and secret.',
    docs: 'https://developer.box.com/guides/box-mcp/remote/',
    hosts: ['app.box.com'],
    kind: 'file',
  },
  {
    key: 'clickup',
    name: 'ClickUp',
    description: 'Spaces, lists and tasks',
    color: 'purple',
    letter: 'C',
    url: 'https://mcp.clickup.com/mcp',
    signIn: 'oauth',
    docs: 'https://help.clickup.com/hc/en-us/articles/33335772678423-What-is-ClickUp-MCP',
    hosts: ['app.clickup.com'],
    kind: 'task',
  },
  {
    key: 'monday',
    name: 'monday.com',
    description: 'Boards, items and updates',
    color: 'red',
    letter: 'M',
    url: 'https://mcp.monday.com/mcp',
    signIn: 'oauth',
    docs: 'https://developer.monday.com/api-reference/docs/mondaycom-mcp',
    hosts: ['*.monday.com'],
    kind: 'item',
  },
  {
    key: 'airtable',
    name: 'Airtable',
    description: 'Bases, tables and records',
    color: 'blue',
    letter: 'A',
    url: 'https://mcp.airtable.com/mcp',
    signIn: 'oauth',
    docs: 'https://support.airtable.com/docs/using-the-airtable-mcp-server',
    hosts: ['airtable.com'],
    kind: 'record',
    search: { tool: 'search_bases', queryArg: 'query', kind: 'base' },
    browse: {
      levels: [
        {
          label: 'Bases',
          tools: ['list_bases'],
          kind: 'base',
          list: ['bases'],
          children: [
            {
              label: 'Tables',
              tools: ['list_tables_for_base'],
              args: { baseId: '$base.id' },
              kind: 'table',
              list: ['tables'],
              children: [
                {
                  label: 'Records',
                  tools: ['list_records_for_table'],
                  args: { baseId: '$base.id', tableId: '$table.id' },
                  kind: 'record',
                  list: ['records'],
                },
              ],
            },
          ],
        },
      ],
    },
  },
  {
    key: 'hubspot',
    name: 'HubSpot',
    description: 'Contacts, companies and deals',
    color: 'orange',
    letter: 'H',
    url: 'https://mcp.hubspot.com',
    signIn: 'oauth-client',
    clientHelp:
      'In HubSpot (Development → MCP Auth Apps), create an MCP auth app with the redirect address below, and paste its client ID and secret.',
    docs: 'https://developers.hubspot.com/docs/build-with-ai/remote-mcp-server',
    hosts: ['app.hubspot.com'],
    kind: 'record',
  },
];

/** Microsoft 365: each app asks only for what it reads, and who you are. */
const microsoft = (...scopes: string[]) => ({
  provider: 'microsoft' as const,
  scopes: ['offline_access', 'openid', 'email', 'User.Read', ...scopes],
});
const ONEDRIVE_LINK =
  /^https:\/\/(?:1drv\.ms\/|onedrive\.live\.com\/|[\w-]+(?:-my)?\.sharepoint\.com\/)\S+$/;
const MICROSOFT_DOCS = 'https://learn.microsoft.com/graph/overview';

/** A drive's files, and the folders' files as deep as they go. */
const driveFiles = (label: string, args: Record<string, unknown>): BrowseLevel => ({
  label,
  tools: ['list_drive_items'],
  args,
  kind: 'file',
  list: ['items'],
  title: ['name'],
  subtitle: ['kind'],
  openWhen: { field: 'kind', is: 'folder' },
  read: { tools: ['read_file'], args: { drive_id: '$file.drive_id', item_id: '$file.id' } },
  recurse: {
    label: 'Inside',
    tools: ['list_drive_items'],
    args: { drive_id: '$file.drive_id', folder_id: '$file.id' },
  },
});

const MICROSOFT_APPS: readonly CatalogApp[] = [
  {
    key: 'onedrive',
    name: 'OneDrive',
    description: 'Your files and what was shared with you',
    color: 'blue',
    letter: 'O',
    url: 'https://graph.microsoft.com',
    signIn: 'builtin',
    builtin: microsoft('Files.Read.All'),
    native: 'onedrive',
    suite: 'microsoft-365',
    docs: MICROSOFT_DOCS,
    hosts: ['onedrive.live.com', '1drv.ms'],
    kind: 'file',
    search: { tool: 'search_files', queryArg: 'query', kind: 'file' },
    previews: [{ pattern: ONEDRIVE_LINK, tool: 'read_shared_link', args: (_m, url) => ({ url }) }],
    browse: {
      levels: [driveFiles('My files', {}), driveFiles('Shared with me', { shared: true })],
    },
  },
  {
    key: 'sharepoint',
    name: 'SharePoint',
    description: 'Sites, their libraries and pages',
    color: 'green',
    letter: 'S',
    url: 'https://graph.microsoft.com',
    signIn: 'builtin',
    builtin: microsoft('Sites.Read.All'),
    native: 'sharepoint',
    suite: 'microsoft-365',
    docs: MICROSOFT_DOCS,
    hosts: ['*.sharepoint.com'],
    kind: 'site',
    search: { tool: 'list_sites', queryArg: 'query', kind: 'site' },
    previews: [{ pattern: ONEDRIVE_LINK, tool: 'read_shared_link', args: (_m, url) => ({ url }) }],
    browse: {
      levels: [
        {
          label: 'Sites',
          tools: ['list_sites'],
          args: { query: '$q' },
          kind: 'site',
          list: ['sites'],
          children: [
            {
              label: 'Libraries',
              tools: ['list_site_libraries'],
              args: { site_id: '$site.id' },
              kind: 'library',
              list: ['libraries'],
              children: [driveFiles('Files', { drive_id: '$library.id' })],
            },
            {
              label: 'Pages',
              tools: ['list_site_pages'],
              args: { site_id: '$site.id' },
              kind: 'page',
              list: ['pages'],
              read: {
                tools: ['read_site_page'],
                args: { site_id: '$site.id', page_id: '$page.id' },
              },
            },
          ],
        },
      ],
    },
  },
  {
    key: 'teams',
    name: 'Microsoft Teams',
    description: 'Teams, channels and your chats',
    color: 'purple',
    letter: 'T',
    url: 'https://graph.microsoft.com',
    signIn: 'builtin',
    // Channel messages need an admin's consent (ChannelMessage.Read.All): channels are
    // linked, not read.
    builtin: microsoft('Team.ReadBasic.All', 'Channel.ReadBasic.All', 'Chat.Read'),
    native: 'teams',
    suite: 'microsoft-365',
    docs: MICROSOFT_DOCS,
    hosts: ['teams.microsoft.com', 'teams.live.com'],
    kind: 'chat',
    browse: {
      levels: [
        {
          label: 'Teams',
          tools: ['list_teams'],
          kind: 'team',
          list: ['teams'],
          children: [
            {
              label: 'Channels',
              tools: ['list_channels'],
              args: { team_id: '$team.id' },
              kind: 'channel',
              list: ['channels'],
            },
          ],
        },
        {
          label: 'Chats',
          tools: ['list_chats'],
          kind: 'chat',
          list: ['chats'],
          children: [
            {
              label: 'Messages',
              tools: ['list_chat_messages'],
              args: { chat_id: '$chat.id' },
              kind: 'message',
              list: ['messages'],
              title: ['text'],
              subtitle: ['from'],
            },
          ],
        },
      ],
    },
  },
  {
    key: 'outlook-calendar',
    name: 'Outlook Calendar',
    description: 'Your calendars and upcoming events',
    color: 'blue',
    letter: 'C',
    url: 'https://graph.microsoft.com',
    signIn: 'builtin',
    builtin: microsoft('Calendars.Read'),
    native: 'outlook-calendar',
    suite: 'microsoft-365',
    docs: MICROSOFT_DOCS,
    hosts: ['outlook.live.com', 'outlook.office.com', 'outlook.office365.com'],
    kind: 'event',
    search: { tool: 'search_events', queryArg: 'query', kind: 'event' },
    browse: {
      levels: [
        {
          label: 'Calendars',
          tools: ['list_calendars'],
          kind: 'calendar',
          list: ['calendars'],
          children: [
            {
              label: 'Upcoming',
              tools: ['list_events'],
              args: { calendar_id: '$calendar.id' },
              kind: 'event',
              list: ['events'],
              subtitle: ['start'],
              read: { tools: ['get_event'], args: { event_id: '$event.id' } },
            },
          ],
        },
      ],
    },
  },
  {
    key: 'microsoft-todo',
    name: 'Microsoft To Do',
    description: 'Your task lists and tasks',
    color: 'blue',
    letter: 'T',
    url: 'https://graph.microsoft.com',
    signIn: 'builtin',
    builtin: microsoft('Tasks.Read'),
    native: 'todo',
    suite: 'microsoft-365',
    docs: MICROSOFT_DOCS,
    hosts: ['to-do.office.com', 'to-do.live.com'],
    kind: 'task',
    browse: {
      levels: [
        {
          label: 'Lists',
          tools: ['list_task_lists'],
          kind: 'list',
          list: ['lists'],
          children: [
            {
              label: 'Tasks',
              tools: ['list_tasks'],
              args: { list_id: '$list.id' },
              kind: 'task',
              list: ['tasks'],
              subtitle: ['status', 'due'],
            },
          ],
        },
      ],
    },
  },
  {
    key: 'onenote',
    name: 'OneNote',
    description: 'Notebooks, sections and pages',
    color: 'purple',
    letter: 'N',
    url: 'https://graph.microsoft.com',
    signIn: 'builtin',
    builtin: microsoft('Notes.Read'),
    native: 'onenote',
    suite: 'microsoft-365',
    docs: MICROSOFT_DOCS,
    hosts: ['onenote.com', 'www.onenote.com'],
    kind: 'page',
    search: { tool: 'search_pages', queryArg: 'query', kind: 'page' },
    browse: {
      levels: [
        {
          label: 'Notebooks',
          tools: ['list_notebooks'],
          kind: 'notebook',
          list: ['notebooks'],
          children: [
            {
              label: 'Sections',
              tools: ['list_sections'],
              args: { notebook_id: '$notebook.id' },
              kind: 'section',
              list: ['sections'],
              children: [
                {
                  label: 'Pages',
                  tools: ['list_pages'],
                  args: { section_id: '$section.id' },
                  kind: 'page',
                  list: ['pages'],
                  read: { tools: ['read_page'], args: { page_id: '$page.id' } },
                },
              ],
            },
          ],
        },
      ],
    },
  },
];

const APPS: readonly CatalogApp[] = [
  {
    key: 'github',
    name: 'GitHub',
    description: 'Issues, pull requests and code',
    color: 'gray',
    letter: 'G',
    url: 'https://api.githubcopilot.com/mcp/',
    signIn: 'token',
    builtin: { provider: 'github', scopes: ['repo', 'read:user', 'user:email'] },
    token: {
      header: 'Authorization',
      prefix: 'Bearer ',
      help: 'A personal access token: GitHub → Settings → Developer settings → Personal access tokens.',
    },
    docs: 'https://github.com/github/github-mcp-server',
    hosts: ['github.com', 'gist.github.com'],
    search: { tool: 'search_issues', queryArg: 'query', kind: 'issue' },
    alsoSearch: [{ tool: 'search_repositories', queryArg: 'query', kind: 'repository' }],
    identity: [{ tool: 'get_me', args: {} }],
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
    browse: {
      levels: [
        {
          label: 'Channels',
          tools: ['slack_search_channels'],
          args: { query: '$q' },
          kind: 'channel',
          list: ['channels', 'results'],
          children: [
            {
              label: 'Messages',
              tools: ['slack_read_channel'],
              args: { channel_id: '$channel.id' },
              kind: 'message',
              list: ['messages'],
              title: ['text'],
              subtitle: ['user_name', 'user'],
              children: [
                {
                  label: 'Thread',
                  tools: ['slack_read_thread'],
                  args: { channel_id: '$channel.id', message_ts: '$message.ts' },
                  kind: 'reply',
                  list: ['messages', 'replies'],
                  title: ['text'],
                  subtitle: ['user_name', 'user'],
                },
              ],
            },
          ],
        },
      ],
    },
  },
  {
    key: 'google-drive',
    name: 'Google Drive',
    description: 'Docs, Sheets, Slides and files',
    color: 'green',
    letter: 'D',
    url: 'https://drivemcp.googleapis.com/mcp/v1',
    signIn: 'oauth-client',
    builtin: {
      provider: 'google',
      scopes: ['openid', 'email', 'https://www.googleapis.com/auth/drive.readonly'],
    },
    clientHelp:
      'In Google Cloud, create an OAuth client (a web application) with the redirect address below, and paste its client ID and secret.',
    suite: 'google-workspace',
    docs: 'https://developers.google.com/workspace/drive/api/guides/configure-mcp-server',
    hosts: ['docs.google.com', 'drive.google.com'],
    search: {
      tool: 'search_files',
      queryArg: 'query',
      format: (words) => `fullText contains ${quoted(words)}`,
      kind: 'file',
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
    builtin: {
      provider: 'google',
      scopes: ['openid', 'email', 'https://www.googleapis.com/auth/gmail.modify'],
    },
    kind: 'email',
    clientHelp:
      'In Google Cloud, turn on the Gmail API, create an OAuth client (a web application) with the redirect address below, and paste its client ID and secret.',
    suite: 'google-workspace',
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
    builtin: {
      provider: 'microsoft',
      scopes: ['offline_access', 'openid', 'email', 'User.Read', 'Mail.ReadWrite', 'Mail.Send'],
    },
    kind: 'email',
    clientHelp:
      'In Microsoft Entra (App registrations), register an app for any organization’s accounts and personal Microsoft accounts, add the redirect address below as a Web redirect, make a client secret, and paste the application (client) ID and the secret.',
    suite: 'microsoft-365',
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
    search: { tool: 'list_issues', queryArg: 'query', kind: 'issue' },
    identity: [{ tool: 'get_user', args: { query: 'me' } }],
    // Teams → their projects, cycles and issues; generic, from the tools' own arguments.
    browse: { roots: ['list_teams', 'list_projects'] },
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
    kind: 'page',
    identity: [
      { tool: 'notion-get-self', args: {} },
      { tool: 'notion-get-user', args: { user_id: 'self' } },
    ],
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
    identity: [{ tool: 'atlassianUserInfo', args: {} }],
    browse: {
      levels: [
        {
          label: 'Sites',
          tools: ['getAccessibleAtlassianResources'],
          kind: 'site',
          children: [
            {
              label: 'Jira projects',
              tools: ['getVisibleJiraProjects'],
              args: { cloudId: '$site.id', maxResults: 50 },
              kind: 'project',
              list: ['values', 'projects'],
              link: '$site.url/browse/$project.key',
              children: [
                {
                  label: 'Issues',
                  tools: ['searchJiraIssuesUsingJql'],
                  args: {
                    cloudId: '$site.id',
                    jql: 'project = "$project.key" ORDER BY updated DESC',
                    maxResults: 50,
                  },
                  kind: 'issue',
                  list: ['issues'],
                  title: ['fields.summary'],
                  subtitle: ['key', 'fields.status.name'],
                  link: '$site.url/browse/$issue.key',
                  read: {
                    tools: ['getJiraIssue'],
                    args: { cloudId: '$site.id', issueIdOrKey: '$issue.key' },
                  },
                },
              ],
            },
            {
              label: 'Confluence spaces',
              tools: ['getConfluenceSpaces'],
              args: { cloudId: '$site.id' },
              kind: 'space',
              list: ['results', 'spaces', 'values'],
              children: [
                confluencePages('Pages', 'getPagesInConfluenceSpace', {
                  cloudId: '$site.id',
                  spaceId: '$space.id',
                }),
              ],
            },
          ],
        },
      ],
    },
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
    kind: 'task',
    // Workspaces → projects → sections and tasks, found from the tools' own parameters.
    browse: { roots: ['asana_list_workspaces', 'list_workspaces', 'get_workspaces'] },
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
    kind: 'issue',
    // Organizations → projects → issues, found from the tools' own parameters.
    browse: { roots: ['find_organizations'] },
    identity: [{ tool: 'whoami', args: {} }],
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
    kind: 'page',
    browse: {
      levels: [
        {
          label: 'Pages',
          tools: ['list_pages'],
          kind: 'page',
          list: ['pages'],
          subtitle: ['kind'],
          read: { tools: ['fetch'], args: { id: '$page.id' } },
          recurse: { label: 'Inside', tools: ['list_pages'], args: { page_id: '$page.id' } },
        },
      ],
    },
  },
];

export const INTEGRATION_CATALOG: readonly CatalogApp[] = [
  ...APPS,
  ...GOOGLE_APPS,
  ...MICROSOFT_APPS,
  ...MORE_APPS,
].map((app) => (INTEGRATION_ICONS[app.key] ? { ...app, icon: INTEGRATION_ICONS[app.key] } : app));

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

/**
 * Every search an app runs (its recipe and any more, e.g. GitHub's repositories as well as
 * issues), for the tools it lists; empty when it has none.
 */
export function searchToolsFor(
  app: CatalogApp | null,
  tools: readonly ToolSummary[],
  disabled: readonly string[] = [],
): SearchRecipe[] {
  const first = searchToolFor(app, tools, disabled);
  if (!first) return [];
  const reads = (name: string) =>
    tools.some((t) => t.name === name && t.readOnly) && !disabled.includes(name);
  return [first, ...(app?.alsoSearch ?? []).filter((r) => reads(r.tool))];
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
  /** What it is, in a word or two ("issue", "Google Doc"). */
  kind: string;
  /** One line about it, for people ("Pull request #12 · owner/repo · open"). */
  subtitle: string;
}

const GOOGLE_KINDS: Record<string, string> = {
  'application/vnd.google-apps.document': 'Google Doc',
  'application/vnd.google-apps.spreadsheet': 'Google Sheet',
  'application/vnd.google-apps.presentation': 'Google Slides',
  'application/vnd.google-apps.form': 'Google Form',
  'application/vnd.google-apps.folder': 'Folder',
  'application/pdf': 'PDF',
};

const capital = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

/** A repository's `owner/name` from a GitHub API link (`…/repos/owner/name`). */
const repoOf = (e: Record<string, unknown>) => {
  const fromUrl = str(e.repository_url)?.match(/\/repos\/([^/]+\/[^/]+)$/)?.[1];
  const repo = e.repository as Record<string, unknown> | undefined;
  return fromUrl ?? str(repo?.full_name) ?? null;
};

const shortDate = (v: unknown) => {
  const s = str(v);
  const d = s ? new Date(s) : null;
  return d && !Number.isNaN(d.getTime()) ? d.toISOString().slice(0, 10) : null;
};

/**
 * What a found thing is and one line about it, from the fields apps' answers usually have
 * (GitHub's issues and repositories, Drive's files, Notion's pages, Linear's issues…), in
 * words: never ids or field names.
 */
export function describeFound(
  e: Record<string, unknown>,
  fallbackKind = 'item',
): { kind: string; subtitle: string } {
  const parts: string[] = [];
  let kind = fallbackKind;
  const mime = str(e.mimeType);
  if (mime) kind = GOOGLE_KINDS[mime] ?? (mime.startsWith('image/') ? 'Image' : 'File');
  else if (e.pull_request || str(e.html_url)?.includes('/pull/')) kind = 'pull request';
  else if (str(e.full_name) && ('stargazers_count' in e || 'forks_count' in e || 'owner' in e))
    kind = 'repository';
  else if (str(e.object) === 'database' || str(e.object) === 'data_source') kind = 'database';
  else if (str(e.object) === 'page') kind = 'page';
  else if (str(e.type) && /^(page|issue|task|file|message|email|database)$/.test(str(e.type)!))
    kind = str(e.type)!;
  const number = typeof e.number === 'number' ? `#${e.number}` : null;
  const key = str(e.identifier) ?? str(e.key);
  parts.push(capital(kind) + (number ? ` ${number}` : key ? ` ${key}` : ''));
  const repo = repoOf(e);
  if (repo) parts.push(repo);
  else if (kind === 'repository' && str(e.full_name)) parts.push(str(e.full_name)!);
  const state = str(e.state) ?? str((e.state as Record<string, unknown> | undefined)?.name);
  const status = str(e.status) ?? str((e.status as Record<string, unknown> | undefined)?.name);
  if (state || status) parts.push((state ?? status)!);
  const edited =
    shortDate(e.modifiedTime) ?? shortDate(e.last_edited_time) ?? shortDate(e.updated_at);
  if (edited) parts.push(`edited ${edited}`);
  return { kind, subtitle: parts.join(' · ').slice(0, 160) };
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
  kind?: string,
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
      ...describeFound(e, kind),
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

/** Who a signed-in account is: its id at the app, and its email (when the app shares it). */
export interface AppIdentity {
  accountId: string | null;
  email: string | null;
  /** The app says the email is verified (false: it says it isn't; null: it doesn't say). */
  emailVerified: boolean | null;
}

/** An identity from what an app's "who am I" tool answered: its id and email, if any. */
export function identityFrom(structured: unknown, text: string): AppIdentity | null {
  let value = structured ?? parseJson(text);
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    const o = value as Record<string, unknown>;
    // Some wrap the person: { user: {...} }, { person: {...} }, { bot: { owner: { user } } }.
    for (const key of ['user', 'person', 'me', 'viewer', 'data']) {
      if (o[key] && typeof o[key] === 'object') value = o[key];
    }
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const o = value as Record<string, unknown>;
  const person = (o.person && typeof o.person === 'object' ? o.person : {}) as Record<
    string,
    unknown
  >;
  const idValue = o.id ?? o.account_id ?? o.accountId ?? o.gid ?? o.login;
  const accountId =
    typeof idValue === 'number' ? String(idValue) : (str(idValue)?.slice(0, 200) ?? null);
  const email = str(o.email) ?? str(person.email) ?? str(o.emailAddress);
  const verified =
    typeof o.email_verified === 'boolean'
      ? o.email_verified
      : typeof o.verified === 'boolean'
        ? o.verified
        : null;
  if (!accountId && !email) return null;
  return {
    accountId,
    email: email && /^[^\s@]+@[^\s@]+$/.test(email) ? email.toLowerCase() : null,
    emailVerified: verified,
  };
}
