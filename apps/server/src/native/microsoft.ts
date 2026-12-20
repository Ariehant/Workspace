/**
 * Microsoft 365's apps as MCP tools the server serves itself (Microsoft's own MCP servers
 * are a gated preview): OneDrive, SharePoint, Teams, Outlook Calendar, To Do and OneNote,
 * over Microsoft Graph as the signed-in person. Every tool only reads, so everything built
 * on MCP tools works with them unchanged: Quick find, previews, drill-down, AI context,
 * buttons and automations, Developer tools.
 */
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import type { NativeApp } from '@workspace/core';
import { z } from 'zod';
import { GraphError, seg, shareId, type Graph, type Json } from './graph';
import { htmlText, officeText, readableFile } from './office';

/** Longest text a read gives back. */
const MAX_TEXT = 50_000;
const TOP = '50';
const DAY = 24 * 60 * 60 * 1000;

const ok = (value: Json): CallToolResult => ({
  structuredContent: value,
  content: [{ type: 'text', text: JSON.stringify(value) }],
});

const failed = (message: string): CallToolResult => ({
  isError: true,
  content: [{ type: 'text', text: message }],
});

const str = (v: unknown): string | undefined => (typeof v === 'string' && v ? v : undefined);
const obj = (v: unknown): Json => (v && typeof v === 'object' ? (v as Json) : {});
const list = (v: unknown): Json[] => (Array.isArray(obj(v).value) ? (obj(v).value as Json[]) : []);
/** A value for an OData string literal (`'it''s'`). */
const odata = (words: string) => words.replace(/'/g, "''");

const id = z.string().min(1).max(500);

type Tool = {
  name: string;
  title: string;
  description: string;
  input: Record<string, z.ZodType>;
  run(args: Record<string, unknown>): Promise<Json>;
};

// --- Files: OneDrive and SharePoint's libraries ------------------------------------------

/** A drive item, as listed (a shared one by what it points at). */
function driveItem(i: Json) {
  const remote = obj(i.remoteItem);
  const item = Object.keys(remote).length ? remote : i;
  return {
    id: str(item.id) ?? '',
    drive_id: str(obj(item.parentReference).driveId) ?? '',
    name: str(i.name) ?? str(item.name) ?? 'Untitled',
    kind: i.folder || remote.folder || i.package ? 'folder' : 'file',
    modified: str(i.lastModifiedDateTime),
    size: typeof item.size === 'number' ? item.size : undefined,
    url: str(i.webUrl) ?? str(item.webUrl),
  };
}

const itemPath = (driveId: string | undefined, itemId: string) =>
  driveId ? `/drives/${seg(driveId)}/items/${seg(itemId)}` : `/me/drive/items/${seg(itemId)}`;

/** A file's details and, for one whose text can be read, its text. */
async function readItem(graph: Graph, path: string) {
  const item = await graph.get(path);
  const name = str(item.name) ?? 'Untitled';
  const base = {
    id: str(item.id),
    name,
    url: str(item.webUrl),
    modified: str(item.lastModifiedDateTime),
    size: item.size,
    by: str(obj(obj(item.lastModifiedBy).user).displayName),
  };
  if (item.folder) {
    const inside = list(await graph.get(`${path}/children`, { $top: TOP }));
    return {
      ...base,
      kind: 'folder',
      text: inside.map((c) => `- ${driveItem(c).name}`).join('\n'),
    };
  }
  if (!readableFile(name)) return { ...base, kind: 'file', text: '' };
  const text = officeText(name, await graph.bytes(`${path}/content`)) ?? '';
  return { ...base, kind: 'file', text: text.slice(0, MAX_TEXT) };
}

const fileTools = (g: Graph): Tool[] => [
  {
    name: 'list_drive_items',
    title: 'List files',
    description:
      'Files and folders: your OneDrive’s top level with nothing given; what was shared with you with `shared`; a library’s top level with `drive_id`; a folder’s contents with `drive_id` and `folder_id`.',
    input: {
      drive_id: id.optional().describe('A drive (library) id'),
      folder_id: id.optional().describe('A folder’s id in that drive'),
      shared: z.boolean().optional().describe('What others shared with you'),
    },
    async run(a) {
      const driveId = str(a.drive_id);
      const folderId = str(a.folder_id);
      const path = a.shared
        ? '/me/drive/sharedWithMe'
        : folderId
          ? `${itemPath(driveId, folderId)}/children`
          : driveId
            ? `/drives/${seg(driveId)}/root/children`
            : '/me/drive/root/children';
      const items = list(await g.get(path, { $top: TOP })).map(driveItem);
      // Folders first, then by name.
      items.sort((x, y) =>
        x.kind === y.kind ? x.name.localeCompare(y.name) : x.kind === 'folder' ? -1 : 1,
      );
      return { items };
    },
  },
  {
    name: 'search_files',
    title: 'Search files',
    description: 'Search your OneDrive (and what was shared with you) by name and content.',
    input: { query: z.string().min(1).max(200) },
    async run(a) {
      const q = odata(String(a.query));
      return {
        items: list(await g.get(`/me/drive/root/search(q='${q}')`, { $top: '25' })).map(driveItem),
      };
    },
  },
  {
    name: 'read_file',
    title: 'Read a file',
    description:
      'A file’s details and its text (Word, Excel, PowerPoint, plain text), or a folder’s contents.',
    input: { item_id: id, drive_id: id.optional() },
    run: (a) => readItem(g, itemPath(str(a.drive_id), String(a.item_id))),
  },
  {
    name: 'read_shared_link',
    title: 'Read a sharing link',
    description: 'What a OneDrive or SharePoint link points at, and its text.',
    input: { url: z.string().url().max(2000) },
    run: (a) => readItem(g, `/shares/${shareId(String(a.url))}/driveItem`),
  },
];

// --- SharePoint ---------------------------------------------------------------------------

const site = (s: Json) => ({
  id: str(s.id) ?? '',
  name: str(s.displayName) ?? str(s.name) ?? 'Untitled site',
  description: str(s.description),
  url: str(s.webUrl),
});

const sharepointTools = (g: Graph): Tool[] => [
  {
    name: 'list_sites',
    title: 'List sites',
    description: 'SharePoint sites: the ones you follow, or those whose name has the words.',
    input: { query: z.string().max(200).optional() },
    async run(a) {
      const q = str(a.query)?.trim();
      let sites = q
        ? list(await g.get('/sites', { search: q }))
        : list(await g.get('/me/followedSites'));
      if (!q && sites.length === 0) sites = list(await g.get('/sites', { search: '*' }));
      return { sites: sites.slice(0, 50).map(site) };
    },
  },
  {
    name: 'list_site_libraries',
    title: 'List a site’s libraries',
    description: 'A SharePoint site’s document libraries (drives).',
    input: { site_id: id },
    async run(a) {
      const drives = list(await g.get(`/sites/${seg(String(a.site_id))}/drives`));
      return {
        libraries: drives.map((d) => ({
          id: str(d.id) ?? '',
          name: str(d.name) ?? 'Documents',
          description: str(d.description),
          url: str(d.webUrl),
        })),
      };
    },
  },
  {
    name: 'list_site_pages',
    title: 'List a site’s pages',
    description: 'A SharePoint site’s pages.',
    input: { site_id: id },
    async run(a) {
      const pages = list(await g.get(`/sites/${seg(String(a.site_id))}/pages`, { $top: TOP }));
      return {
        pages: pages.map((p) => ({
          id: str(p.id) ?? '',
          title: str(p.title) ?? str(p.name) ?? 'Untitled page',
          url: str(p.webUrl),
          modified: str(p.lastModifiedDateTime),
        })),
      };
    },
  },
  {
    name: 'read_site_page',
    title: 'Read a site page',
    description: 'A SharePoint page’s text.',
    input: { site_id: id, page_id: id },
    async run(a) {
      const page = await g.get(
        `/sites/${seg(String(a.site_id))}/pages/${seg(String(a.page_id))}/microsoft.graph.sitePage`,
        { $expand: 'canvasLayout' },
      );
      const html: string[] = [];
      const walk = (v: unknown) => {
        if (Array.isArray(v)) v.forEach(walk);
        else if (v && typeof v === 'object') {
          const o = v as Json;
          if (typeof o.innerHtml === 'string') html.push(o.innerHtml);
          Object.values(o).forEach(walk);
        }
      };
      walk(page.canvasLayout);
      return {
        id: str(page.id),
        title: str(page.title),
        url: str(page.webUrl),
        text: [str(page.description), ...html.map(htmlText)]
          .filter(Boolean)
          .join('\n\n')
          .slice(0, MAX_TEXT),
      };
    },
  },
];

// --- Teams --------------------------------------------------------------------------------

const teamsTools = (g: Graph): Tool[] => [
  {
    name: 'list_teams',
    title: 'List teams',
    description: 'The Teams teams you are in.',
    input: {},
    async run() {
      return {
        teams: list(await g.get('/me/joinedTeams')).map((t) => ({
          id: str(t.id) ?? '',
          name: str(t.displayName) ?? 'Team',
          description: str(t.description),
        })),
      };
    },
  },
  {
    name: 'list_channels',
    title: 'List a team’s channels',
    description: 'A team’s channels, with their links.',
    input: { team_id: id },
    async run(a) {
      return {
        channels: list(await g.get(`/teams/${seg(String(a.team_id))}/channels`)).map((c) => ({
          id: str(c.id) ?? '',
          name: str(c.displayName) ?? 'Channel',
          description: str(c.description),
          url: str(c.webUrl),
        })),
      };
    },
  },
  {
    name: 'list_chats',
    title: 'List chats',
    description: 'Your Teams chats (one-on-one, group and meeting chats).',
    input: {},
    async run() {
      const chats = list(
        await g.get('/me/chats', {
          $expand: 'members',
          $top: TOP,
          $orderby: 'lastMessagePreview/createdDateTime desc',
        }),
      );
      return {
        chats: chats.map((c) => {
          const people = (Array.isArray(c.members) ? (c.members as Json[]) : [])
            .map((m) => str(m.displayName))
            .filter(Boolean);
          return {
            id: str(c.id) ?? '',
            name: str(c.topic) ?? (people.join(', ') || 'Chat'),
            kind: str(c.chatType),
            url: str(c.webUrl),
          };
        }),
      };
    },
  },
  {
    name: 'list_chat_messages',
    title: 'List a chat’s messages',
    description: 'A chat’s latest messages, newest first.',
    input: { chat_id: id },
    async run(a) {
      const messages = list(
        await g.get(`/me/chats/${seg(String(a.chat_id))}/messages`, { $top: TOP }),
      ).filter((m) => m.messageType === undefined || m.messageType === 'message');
      return {
        messages: messages.map((m) => {
          const body = obj(m.body);
          const text =
            body.contentType === 'html'
              ? htmlText(str(body.content) ?? '')
              : (str(body.content) ?? '');
          return {
            id: str(m.id) ?? '',
            text: text.slice(0, 2000),
            from: str(obj(obj(m.from).user).displayName),
            created: str(m.createdDateTime),
            url: str(m.webUrl),
          };
        }),
      };
    },
  },
];

// --- Outlook Calendar ---------------------------------------------------------------------

const event = (e: Json) => ({
  id: str(e.id) ?? '',
  title: str(e.subject) ?? '(No title)',
  start: str(obj(e.start).dateTime),
  end: str(obj(e.end).dateTime),
  timeZone: str(obj(e.start).timeZone),
  location: str(obj(e.location).displayName),
  url: str(e.webLink),
});

const calendarTools = (g: Graph): Tool[] => [
  {
    name: 'list_calendars',
    title: 'List calendars',
    description: 'Your Outlook calendars.',
    input: {},
    async run() {
      return {
        calendars: list(await g.get('/me/calendars')).map((c) => ({
          id: str(c.id) ?? '',
          name: str(c.name) ?? 'Calendar',
          owner: str(obj(c.owner).name),
        })),
      };
    },
  },
  {
    name: 'list_events',
    title: 'List upcoming events',
    description: 'A calendar’s events from now, for `days` days (14 unless said).',
    input: { calendar_id: id, days: z.number().int().min(1).max(90).optional() },
    async run(a) {
      const now = new Date();
      const days = typeof a.days === 'number' ? a.days : 14;
      const events = list(
        await g.get(`/me/calendars/${seg(String(a.calendar_id))}/calendarView`, {
          startDateTime: now.toISOString(),
          endDateTime: new Date(now.getTime() + days * DAY).toISOString(),
          $orderby: 'start/dateTime',
          $top: TOP,
        }),
      );
      return { events: events.map(event) };
    },
  },
  {
    name: 'search_events',
    title: 'Search events',
    description: 'Your events whose title has the words.',
    input: { query: z.string().min(1).max(200) },
    async run(a) {
      const events = list(
        await g.get('/me/events', {
          $filter: `contains(subject,'${odata(String(a.query))}')`,
          $top: '25',
        }),
      );
      return { events: events.map(event) };
    },
  },
  {
    name: 'get_event',
    title: 'Read an event',
    description: 'An event’s details: when, where, who and its notes.',
    input: { event_id: id },
    async run(a) {
      const e = await g.get(`/me/events/${seg(String(a.event_id))}`);
      const body = obj(e.body);
      const people = (Array.isArray(e.attendees) ? (e.attendees as Json[]) : [])
        .map((x) => str(obj(x.emailAddress).name) ?? str(obj(x.emailAddress).address))
        .filter(Boolean);
      return {
        ...event(e),
        organizer: str(obj(obj(e.organizer).emailAddress).name),
        attendees: people,
        notes: (body.contentType === 'html'
          ? htmlText(str(body.content) ?? '')
          : (str(body.content) ?? '')
        ).slice(0, MAX_TEXT),
      };
    },
  },
];

// --- To Do --------------------------------------------------------------------------------

const todoTools = (g: Graph): Tool[] => [
  {
    name: 'list_task_lists',
    title: 'List task lists',
    description: 'Your Microsoft To Do lists.',
    input: {},
    async run() {
      return {
        lists: list(await g.get('/me/todo/lists')).map((l) => ({
          id: str(l.id) ?? '',
          name: str(l.displayName) ?? 'Tasks',
        })),
      };
    },
  },
  {
    name: 'list_tasks',
    title: 'List tasks',
    description: 'A list’s tasks; open ones unless `all`.',
    input: { list_id: id, all: z.boolean().optional() },
    async run(a) {
      const tasks = list(
        await g.get(`/me/todo/lists/${seg(String(a.list_id))}/tasks`, {
          $top: TOP,
          ...(!a.all && { $filter: "status ne 'completed'" }),
        }),
      );
      return {
        tasks: tasks.map((t) => ({
          id: str(t.id) ?? '',
          title: str(t.title) ?? '(No title)',
          status: str(t.status),
          due: str(obj(t.dueDateTime).dateTime)?.slice(0, 10),
          notes: str(obj(t.body).content)?.slice(0, 2000),
        })),
      };
    },
  },
];

// --- OneNote ------------------------------------------------------------------------------

const webUrl = (o: Json) => str(obj(obj(o.links).oneNoteWebUrl).href);

const onenoteTools = (g: Graph): Tool[] => [
  {
    name: 'list_notebooks',
    title: 'List notebooks',
    description: 'Your OneNote notebooks.',
    input: {},
    async run() {
      return {
        notebooks: list(await g.get('/me/onenote/notebooks')).map((n) => ({
          id: str(n.id) ?? '',
          name: str(n.displayName) ?? 'Notebook',
          url: webUrl(n),
        })),
      };
    },
  },
  {
    name: 'list_sections',
    title: 'List a notebook’s sections',
    description: 'A notebook’s sections.',
    input: { notebook_id: id },
    async run(a) {
      return {
        sections: list(
          await g.get(`/me/onenote/notebooks/${seg(String(a.notebook_id))}/sections`),
        ).map((s) => ({ id: str(s.id) ?? '', name: str(s.displayName) ?? 'Section' })),
      };
    },
  },
  {
    name: 'list_pages',
    title: 'List a section’s pages',
    description: 'A section’s pages.',
    input: { section_id: id },
    async run(a) {
      return {
        pages: list(
          await g.get(`/me/onenote/sections/${seg(String(a.section_id))}/pages`, {
            $top: TOP,
          }),
        ).map((p) => ({
          id: str(p.id) ?? '',
          title: str(p.title) ?? 'Untitled page',
          url: webUrl(p),
          modified: str(p.lastModifiedDateTime),
        })),
      };
    },
  },
  {
    name: 'search_pages',
    title: 'Search pages',
    description: 'Your OneNote pages whose title has the words.',
    input: { query: z.string().min(1).max(200) },
    async run(a) {
      return {
        pages: list(
          await g.get('/me/onenote/pages', {
            $filter: `contains(tolower(title),'${odata(String(a.query).toLowerCase())}')`,
            $top: '25',
          }),
        ).map((p) => ({
          id: str(p.id) ?? '',
          title: str(p.title) ?? 'Untitled page',
          url: webUrl(p),
        })),
      };
    },
  },
  {
    name: 'read_page',
    title: 'Read a page',
    description: 'A OneNote page’s text.',
    input: { page_id: id },
    async run(a) {
      const pageId = seg(String(a.page_id));
      const page = await g.get(`/me/onenote/pages/${pageId}`);
      const html = new TextDecoder().decode(await g.bytes(`/me/onenote/pages/${pageId}/content`));
      return {
        id: str(page.id),
        title: str(page.title),
        url: webUrl(page),
        text: htmlText(html).slice(0, MAX_TEXT),
      };
    },
  },
];

// --- The server ---------------------------------------------------------------------------

const TOOLS: Record<NativeApp, (g: Graph) => Tool[]> = {
  onedrive: fileTools,
  sharepoint: (g) => [
    ...sharepointTools(g),
    ...fileTools(g).filter((t) => t.name !== 'search_files'),
  ],
  teams: teamsTools,
  'outlook-calendar': calendarTools,
  todo: todoTools,
  onenote: onenoteTools,
};

/** The tool names each app serves (for the directory and tests). */
export const nativeToolNames = (app: NativeApp) =>
  TOOLS[app](null as unknown as Graph).map((t) => t.name);

/** An MCP server for one Microsoft 365 app, reading Graph as one person. */
export function microsoftServer(app: NativeApp, client: Graph): McpServer {
  const server = new McpServer(
    { name: `workspace-${app}`, version: '1' },
    { instructions: 'Microsoft 365, read through Microsoft Graph as the signed-in person.' },
  );
  for (const tool of TOOLS[app](client)) {
    server.registerTool(
      tool.name,
      {
        title: tool.title,
        description: tool.description,
        inputSchema: tool.input,
        annotations: { readOnlyHint: true, openWorldHint: true },
      },
      async (args: Record<string, unknown>) => {
        try {
          return ok(await tool.run(args));
        } catch (error) {
          if (error instanceof GraphError && error.status !== 401) return failed(error.message);
          throw error;
        }
      },
    );
  }
  return server;
}
