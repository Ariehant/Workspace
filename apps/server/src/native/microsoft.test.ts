/** Microsoft 365's tools against a stand-in Graph (no network), and Office files' text. */
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { NativeApp } from '@workspace/core';
import { strToU8, zipSync } from 'fflate';
import { describe, expect, it } from 'vitest';
import { GraphError, type Graph } from './graph';
import { microsoftServer, nativeToolNames } from './microsoft';
import { htmlText, officeText } from './office';

type Answers = Record<string, unknown>;

function stubGraph(answers: Answers) {
  const calls: string[] = [];
  const graph: Graph = {
    unauthorized: false,
    async get<T>(path: string, query?: Record<string, string>) {
      calls.push(`${path}${query ? `?${new URLSearchParams(query)}` : ''}`);
      if (!(path in answers)) throw new GraphError(`404: no ${path}`, 404);
      return answers[path] as T;
    },
    async bytes(path: string) {
      calls.push(path);
      const v = answers[path];
      if (v instanceof Uint8Array) return v;
      if (typeof v === 'string') return strToU8(v);
      throw new GraphError(`404: no ${path}`, 404);
    },
  };
  return { graph, calls };
}

async function connect(app: NativeApp, answers: Answers) {
  const { graph, calls } = stubGraph(answers);
  const server = microsoftServer(app, graph);
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(b);
  const client = new Client({ name: 'test', version: '1' });
  await client.connect(a);
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const r = await client.callTool({ name, arguments: args });
    return r.isError
      ? { error: (r.content as { text: string }[])[0]!.text }
      : (r.structuredContent as Record<string, any>); // eslint-disable-line @typescript-eslint/no-explicit-any
  };
  return { client, call, calls };
}

describe('Microsoft 365 tools', () => {
  it('every tool only reads, and each app has its own', async () => {
    for (const app of [
      'onedrive',
      'sharepoint',
      'teams',
      'outlook-calendar',
      'todo',
      'onenote',
    ] as const) {
      const { client } = await connect(app, {});
      const tools = (await client.listTools()).tools;
      expect(tools.map((t) => t.name).sort()).toEqual(nativeToolNames(app).sort());
      for (const t of tools) expect(t.annotations?.readOnlyHint).toBe(true);
    }
    expect(nativeToolNames('teams')).not.toContain('read_file');
  });

  it('SharePoint: followed sites (any site when none), libraries, pages and their text', async () => {
    const { call, calls } = await connect('sharepoint', {
      '/me/followedSites': { value: [] },
      '/sites': {
        value: [{ id: 's1', displayName: 'Lab', webUrl: 'https://c.sharepoint.com/sites/lab' }],
      },
      '/sites/s1/drives': { value: [{ id: 'd9', name: 'Documents' }] },
      '/sites/s1/pages': { value: [{ id: 'p1', title: 'Safety' }] },
      '/sites/s1/pages/p1/microsoft.graph.sitePage': {
        id: 'p1',
        title: 'Safety',
        canvasLayout: {
          horizontalSections: [
            { columns: [{ webparts: [{ innerHtml: '<p>Wear <b>goggles</b></p>' }] }] },
          ],
        },
      },
    });
    expect((await call('list_sites')).sites).toEqual([
      expect.objectContaining({ id: 's1', name: 'Lab' }),
    ]);
    expect(calls).toEqual(['/me/followedSites', '/sites?search=*']);
    await call('list_sites', { query: 'lab' });
    expect(calls.at(-1)).toBe('/sites?search=lab');
    expect((await call('list_site_libraries', { site_id: 's1' })).libraries[0].name).toBe(
      'Documents',
    );
    expect((await call('list_site_pages', { site_id: 's1' })).pages[0].title).toBe('Safety');
    expect((await call('read_site_page', { site_id: 's1', page_id: 'p1' })).text).toBe(
      'Wear goggles',
    );
  });

  it('Outlook Calendar: calendars, the next two weeks, search and an event’s notes', async () => {
    const { call, calls } = await connect('outlook-calendar', {
      '/me/calendars': { value: [{ id: 'cal 1', name: 'Calendar' }] },
      '/me/calendars/cal%201/calendarView': {
        value: [
          {
            id: 'e1',
            subject: 'Arm review',
            start: { dateTime: '2026-12-21T10:00:00', timeZone: 'UTC' },
            end: { dateTime: '2026-12-21T11:00:00' },
            webLink: 'https://outlook.live.com/calendar/item/e1',
          },
        ],
      },
      '/me/events': { value: [] },
      '/me/events/e1': {
        id: 'e1',
        subject: 'Arm review',
        body: { contentType: 'html', content: '<div>Bring the <i>gripper</i></div>' },
        attendees: [{ emailAddress: { name: 'Grace' } }],
      },
    });
    expect((await call('list_calendars')).calendars[0].id).toBe('cal 1');
    const events = (await call('list_events', { calendar_id: 'cal 1' })).events;
    expect(events[0]).toMatchObject({
      title: 'Arm review',
      url: 'https://outlook.live.com/calendar/item/e1',
    });
    const view = new URL(`http://x${calls.at(-1)}`).searchParams;
    const span = Date.parse(view.get('endDateTime')!) - Date.parse(view.get('startDateTime')!);
    expect(span).toBe(14 * 24 * 60 * 60 * 1000);
    await call('search_events', { query: "Ada's" });
    expect(new URL(`http://x${calls.at(-1)}`).searchParams.get('$filter')).toBe(
      "contains(subject,'Ada''s')",
    );
    expect(await call('get_event', { event_id: 'e1' })).toMatchObject({
      attendees: ['Grace'],
      notes: 'Bring the gripper',
    });
  });

  it('To Do: open tasks unless asked for all', async () => {
    const { call, calls } = await connect('todo', {
      '/me/todo/lists': { value: [{ id: 'l1', displayName: 'Lab' }] },
      '/me/todo/lists/l1/tasks': {
        value: [
          {
            id: 't1',
            title: 'Order servos',
            status: 'notStarted',
            dueDateTime: { dateTime: '2026-12-24T00:00:00' },
          },
        ],
      },
    });
    expect((await call('list_task_lists')).lists).toEqual([{ id: 'l1', name: 'Lab' }]);
    expect((await call('list_tasks', { list_id: 'l1' })).tasks[0]).toMatchObject({
      title: 'Order servos',
      due: '2026-12-24',
    });
    expect(new URL(`http://x${calls.at(-1)}`).searchParams.get('$filter')).toBe(
      "status ne 'completed'",
    );
    await call('list_tasks', { list_id: 'l1', all: true });
    expect(calls.at(-1)).not.toContain('filter');
  });

  it('OneNote: notebooks → sections → pages, and a page’s text', async () => {
    const { call } = await connect('onenote', {
      '/me/onenote/notebooks': {
        value: [
          {
            id: 'n1',
            displayName: 'Lab',
            links: { oneNoteWebUrl: { href: 'https://onenote.com/n1' } },
          },
        ],
      },
      '/me/onenote/notebooks/n1/sections': { value: [{ id: 's1', displayName: 'Arm' }] },
      '/me/onenote/sections/s1/pages': { value: [{ id: 'pg1', title: 'Torque' }] },
      '/me/onenote/pages/pg1': { id: 'pg1', title: 'Torque' },
      '/me/onenote/pages/pg1/content':
        '<html><body><h1>Torque</h1><p>2&nbsp;Nm at the wrist</p></body></html>',
    });
    expect((await call('list_notebooks')).notebooks[0]).toMatchObject({
      name: 'Lab',
      url: 'https://onenote.com/n1',
    });
    expect((await call('list_sections', { notebook_id: 'n1' })).sections[0].name).toBe('Arm');
    expect((await call('list_pages', { section_id: 's1' })).pages[0].title).toBe('Torque');
    expect((await call('read_page', { page_id: 'pg1' })).text).toBe('Torque\n2 Nm at the wrist');
  });

  it('says what Graph said when something is missing', async () => {
    const { call } = await connect('onedrive', {});
    expect(await call('read_file', { item_id: 'nope' })).toEqual({
      error: '404: no /me/drive/items/nope',
    });
  });
});

describe('Office files’ text', () => {
  it('reads a deck slide by slide, in order', () => {
    const slide = (text: string) =>
      strToU8(`<p:sld><p:txBody><a:p><a:r><a:t>${text}</a:t></a:r></a:p></p:txBody></p:sld>`);
    const pptx = zipSync({
      'ppt/slides/slide10.xml': slide('Last'),
      'ppt/slides/slide2.xml': slide('Second'),
      'ppt/slides/slide1.xml': slide('First &lt;3'),
    });
    expect(officeText('Deck.pptx', pptx)).toBe(
      '## Slide 1\nFirst <3\n\n## Slide 2\nSecond\n\n## Slide 3\nLast',
    );
  });

  it('reads plain text, and nothing for a file it can’t (or a broken one)', () => {
    expect(officeText('notes.md', strToU8('# Hi'))).toBe('# Hi');
    expect(officeText('photo.png', new Uint8Array([1, 2]))).toBeNull();
    expect(officeText('broken.docx', strToU8('not a zip'))).toBeNull();
  });

  it('turns HTML into text', () => {
    expect(htmlText('<script>x()</script><p>One</p><p>Two &amp; three</p>')).toBe(
      'One\nTwo & three',
    );
  });
});
