import {
  commentsDocId,
  getUsersMap,
  listCustomEmoji,
  listPages,
  listUsers,
  readThreads,
} from '@workspace/core';
import { readDatabase, type Property } from '@workspace/database';
import { contentJson, type JSONContent } from '@workspace/editor';
import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import type { ImportTarget } from '../import';
import { blocks, type BlockContext } from './blocks';
import { NotionApiError, NotionClient } from './client';
import { importNotionApi, previewNotion } from './import';
import { formulaSource, planProperty } from './properties';
import {
  ALICE,
  COURSES,
  MIDTERM,
  VISION,
  block,
  fakeNotionAnswer,
  nid,
  sources,
  text,
  type FakeAnswer,
} from './fixture';
import { cellValue } from './properties';
import { groupIssues, reportMarkdown } from '../report';
import type { NotionPropertySchema } from './types';

const json = (data: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });

/** The fixture's Notion, through a fake fetch. */
function fakeNotion(
  options: {
    usersForbidden?: boolean;
    viewsForbidden?: boolean;
    owner?: string;
    /** Change an answer (by path, after `/v1/`). */
    change?: (path: string, answer: FakeAnswer) => FakeAnswer;
  } = {},
) {
  const base = 'https://notion.test';
  const fetchFn = (async (input: string | URL | Request) => {
    const url = new URL(String(input));
    const fake = fakeNotionAnswer(url.pathname + url.search, { base, ...options });
    const answer = options.change
      ? options.change(url.pathname.replace(/^\/v1\//, ''), fake)
      : fake;
    return answer.bytes
      ? new Response(answer.bytes as Uint8Array<ArrayBuffer>, { status: answer.status })
      : json(answer.json, answer.status, answer.headers);
  }) as typeof fetch;
  const client = new NotionClient({
    token: 'ntn_test',
    base,
    fetch: fetchFn,
    sleep: async () => {},
    perSecond: 1000,
  });
  return { client };
}

function target() {
  const workspace = new Y.Doc();
  const docs = new Map<string, Y.Doc>();
  const stored: string[] = [];
  const t: ImportTarget = {
    workspace,
    doc: (id) => {
      if (!docs.has(id)) docs.set(id, new Y.Doc());
      return docs.get(id)!;
    },
    storeFile: (_bytes, name) => {
      stored.push(name);
      return `file-${stored.length}`;
    },
  };
  const page = (name: string) => listPages(workspace).find((p) => p.title === name)!;
  return { t, workspace, docs, page, stored };
}

const types = (content: JSONContent[]): string[] =>
  content.flatMap((n) => [n.type!, ...types(n.content ?? [])]);

describe('Notion API client', () => {
  it('sends the token and version, pages through lists and waits out a 429', async () => {
    const calls: { url: string; headers: Record<string, string> }[] = [];
    const slept: number[] = [];
    let n = 0;
    const client = new NotionClient({
      token: 'ntn_secret',
      base: 'https://notion.test/',
      sleep: async (ms) => void slept.push(ms),
      perSecond: 1000,
      fetch: (async (input: string, init: RequestInit) => {
        calls.push({ url: String(input), headers: init.headers as Record<string, string> });
        n++;
        if (n === 1)
          return json({ code: 'rate_limited', message: 'slow down' }, 429, { 'retry-after': '2' });
        if (n === 2) return json({ results: [1, 2], has_more: true, next_cursor: 'c2' });
        return json({ results: [3], has_more: false, next_cursor: null });
      }) as typeof fetch,
    });
    expect(await client.all('GET', 'users')).toEqual([1, 2, 3]);
    expect(slept).toContain(2000);
    expect(calls[0]!.url).toBe('https://notion.test/v1/users?page_size=100');
    expect(calls[2]!.url).toContain('start_cursor=c2');
    expect(calls[0]!.headers.Authorization).toBe('Bearer ntn_secret');
    expect(calls[0]!.headers['Notion-Version']).toBeTruthy();
  });

  it('says what a refused token means, without the token', async () => {
    const client = new NotionClient({
      token: 'ntn_secret',
      sleep: async () => {},
      fetch: (async () =>
        json(
          { code: 'unauthorized', message: 'API token is invalid.' },
          401,
        )) as unknown as typeof fetch,
    });
    const error = await client.get('users/me').catch((e: unknown) => e);
    expect(error).toBeInstanceOf(NotionApiError);
    expect((error as Error).message).toMatch(/didn't accept the token/);
    expect((error as Error).message).not.toContain('ntn_secret');
  });

  it('retries a server error, then gives up', async () => {
    let n = 0;
    const client = new NotionClient({
      token: 't',
      sleep: async () => {},
      fetch: (async () => {
        n++;
        return json({ code: 'service_unavailable', message: 'busy' }, 503);
      }) as unknown as typeof fetch,
    });
    await expect(client.get('users/me')).rejects.toThrow(/busy/);
    expect(n).toBe(4);
  });
});

describe('Notion API pieces', () => {
  it('rewrites formula references to names', () => {
    const names: Record<string, string> = { cr: 'Credits', 'a%3Db': 'Odd' };
    expect(
      formulaSource(
        'if({{notion:block_property:cr:abc:def}} > 3, {{notion:block_property:a%253Db:x:y}}, 0)',
        (id) => names[id] ?? names[encodeURIComponent(id)] ?? null,
      ),
    ).toBe('if(prop("Credits") > 3, prop("Odd"), 0)');
  });

  it('keeps status groups', () => {
    const planned = planProperty(
      (sources[COURSES] as { properties: Record<string, NotionPropertySchema> }).properties.Status!,
      () => {},
      'Courses',
    );
    expect(planned.type).toBe('status');
    expect((planned.config.options ?? []).map((o) => [o.name, o.group])).toEqual([
      ['Not started', 'todo'],
      ['Ongoing', 'inProgress'],
      ['Completed', 'complete'],
    ]);
  });

  it('turns blocks into editor content, with a note where a button was', async () => {
    const warnings: string[] = [];
    const ctx: BlockContext = {
      idOf: () => null,
      userOf: () => null,
      file: async () => null,
      database: () => null,
      warn: (m) => warnings.push(m),
      where: 'Test',
    };
    const content = await blocks(
      [
        block(nid(1), 'bulleted_list_item', { rich_text: [text('one')] }),
        block(nid(2), 'bulleted_list_item', { rich_text: [text('two')] }),
        block(nid(3), 'unsupported', { block_type: 'button' }),
        block(nid(4), 'code', { rich_text: [text('ls')], language: 'shell' }),
      ] as never,
      ctx,
    );
    expect(content.map((n) => n.type)).toEqual(['bulletList', 'callout', 'codeBlock']);
    expect(content[0]!.content).toHaveLength(2);
    expect(content[2]!.attrs?.language).toBe('bash');
    expect(warnings.join('\n')).toMatch(/button/i);
  });
});

describe('Notion API import', () => {
  it('counts what a token can see', async () => {
    const { client } = fakeNotion();
    expect(await previewNotion(client)).toEqual({ workspace: 'Study', pages: 2, databases: 2 });
  });

  it('moves pages, databases, rows and people across', async () => {
    const { client } = fakeNotion();
    const { t, docs, page, stored } = target();
    const progress: [number, number][] = [];
    const report = await importNotionApi(client, t, {
      title: 'Notion',
      onProgress: (done, total) => progress.push([done, total]),
    });
    expect(report).toMatchObject({ pages: 2, databases: 2, rows: 3, views: 4, templates: 1 });
    // Pages and rows, then each database's views and templates: full only at the end.
    expect(progress.at(-1)).toEqual([9, 9]);
    const full = progress.findIndex(([done, total]) => done >= total);
    expect(progress.slice(full)).toEqual(progress.slice(full).map(() => [9, 9]));

    // The tree: Dashboard (with its icon and cover) holds Courses and Notes.
    const root = page('Notion');
    const dashboard = page('Dashboard');
    expect(dashboard.parentId).toBe(root.id);
    expect(dashboard.icon).toBe('📕');
    expect(dashboard.cover).toMatchObject({ kind: 'file' });
    expect(page('Notes').parentId).toBe(dashboard.id);
    const courses = page('Courses');
    expect(courses.parentId).toBe(dashboard.id);
    expect(courses.icon).toBe('🎓');
    expect(page('Exams').parentId).toBe(root.id);
    expect(stored).toEqual(['party.png', 'desk.jpg', 'robotics.jpg']);

    // The Dashboard's content: columns, the button's note, a link and the linked gallery.
    const content = contentJson(docs.get(dashboard.id)!);
    const kinds = types(content);
    expect(kinds).toContain('columnList');
    expect(kinds).toContain('callout');
    expect(kinds).toContain('linkedDatabase');
    expect(kinds).toContain('pageLink');
    const linked = content.find((n) => n.type === 'linkedDatabase');
    expect(linked?.attrs?.databaseId).toBe(courses.id);
    expect(types(contentJson(docs.get(page('Notes').id)!))).toContain('paragraph');

    // Courses: the properties, with relations, rollups and formulas.
    const db = readDatabase(docs.get(courses.id)!);
    const prop = (name: string) => db.properties.find((p) => p.name === name)!;
    expect(db.properties.map((p) => p.name)).toEqual(
      expect.arrayContaining([
        'Name',
        'Year',
        'Status',
        'Credits',
        'Double',
        'Weird',
        'Teacher',
        'Exams',
        'Exam count',
        'Add',
      ]),
    );
    expect(db.properties.some((p) => p.name === 'Tags')).toBe(false);
    expect(prop('Double')).toMatchObject({
      type: 'formula',
      config: { expression: 'prop("Credits") * 2' },
    });
    expect(prop('Weird').type).toBe('text');
    expect(prop('Exams').type).toBe('relation');
    expect(prop('Exam count')).toMatchObject({
      type: 'rollup',
      config: { calculation: 'countAll' },
    });
    expect(prop('Add').type).toBe('button');
    const exams = readDatabase(docs.get(page('Exams').id)!);
    const course = exams.properties.find((p) => p.name === 'Course')!;
    expect(prop('Exams').config.databaseId).toBe(page('Exams').id);
    expect(prop('Exams').config.syncedPropertyId).toBe(course.id);
    expect(course.config.syncedPropertyId).toBe(prop('Exams').id);

    // The rows and their values.
    const robotics = db.rows.find((r) => r.title === 'Robotics')!;
    const vision = db.rows.find((r) => r.title === 'Vision')!;
    expect(robotics.values[prop('Status').id]).toBe('s2');
    expect(robotics.values[prop('Credits').id]).toBe(4);
    expect(robotics.values[prop('Weird').id]).toBe('kept');
    expect(robotics.values[prop('Teacher').id]).toEqual([robotics.createdBy]);
    expect(robotics.createdBy).toBeTruthy();
    const midterm = exams.rows[0]!;
    expect(robotics.values[prop('Exams').id]).toEqual([midterm.id]);
    // An option Notion's schema didn't list (a value set before it was renamed) is added.
    expect(prop('Year').config.options?.map((o) => o.name)).toEqual(['1st', '2nd']);
    expect(vision.values[prop('Year').id]).toBe('y2');
    // A row's own content.
    expect(types(contentJson(docs.get(robotics.id)!))).toContain('taskItem');

    expect(report.warnings.join('\n')).toMatch(/button/i);
    expect(report.warnings.join('\n')).toMatch(/Weird/);

    // Views: the table with its columns, widths and sort; the board by status group; a map
    // (which we don't have) as a table.
    const own = db.views.filter((v) => v.viewSet === courses.id);
    expect(own.map((v) => [v.name, v.type])).toEqual([
      ['All courses', 'table'],
      ['By status', 'board'],
      ['Map', 'table'],
    ]);
    expect(own[0]!.properties.slice(0, 4)).toEqual([
      { id: prop('Name').id, visible: true, width: 280 },
      { id: prop('Status').id, visible: true, width: 140 },
      { id: prop('Year').id, visible: true },
      { id: prop('Credits').id, visible: false },
    ]);
    // The properties Notion's view didn't name stay hidden there.
    expect(own[0]!.properties.slice(4).every((p) => !p.visible)).toBe(true);
    expect(own[0]!.properties).toHaveLength(db.properties.length);
    expect(own[0]!.sorts).toEqual([{ propertyId: prop('Credits').id, direction: 'desc' }]);
    expect(own[0]!.wrap).toBe(true);
    expect(own[1]!.groupBy).toMatchObject({ propertyId: prop('Status').id, statusBucket: 'group' });
    expect(report.warnings.join('\n')).toMatch(/map view “Map”/);

    // The Dashboard's gallery: Courses, only the ongoing ones, with page covers.
    const gallery = db.views.find((v) => v.viewSet === linked?.attrs?.viewSet)!;
    expect(gallery).toMatchObject({
      name: 'Current Courses',
      type: 'gallery',
      cardPreview: { kind: 'cover' },
      cardSize: 'large',
      fitImage: false,
    });
    expect(gallery.filter?.filters).toEqual([
      expect.objectContaining({ propertyId: prop('Status').id, operator: 'is', value: ['s2'] }),
    ]);
    expect(robotics.cover).toMatchObject({ kind: 'file' });

    // The template, the database's default.
    const template = db.rows.find((r) => r.isTemplate)!;
    expect(template).toMatchObject({ title: 'New course' });
    expect(template.values[prop('Status').id]).toBe('s1');
    expect(db.meta.defaultTemplateId).toBe(template.id);
    expect(types(contentJson(docs.get(template.id)!))).toContain('heading');
    expect(db.rows.filter((r) => !r.isTemplate)).toHaveLength(2);

    // The synced block: one shared doc, on Notes and in Robotics.
    const syncedOn = (id: string) =>
      contentJson(docs.get(id)!).find((n) => n.type === 'syncedBlock')?.attrs?.syncedId;
    const shared = syncedOn(page('Notes').id);
    expect(shared).toBeTruthy();
    expect(syncedOn(robotics.id)).toBe(shared);
    expect(JSON.stringify(contentJson(docs.get(shared)!))).toContain('Exam week: no new tasks');
  });

  it('brings comments and custom emoji', async () => {
    const { client } = fakeNotion();
    const { t, workspace, docs, page } = target();
    const report = await importNotionApi(client, t, { title: 'Notion' });
    expect(report).toMatchObject({ comments: 2, emoji: 1 });

    // The workspace has the emoji, and Notes shows it.
    expect(listCustomEmoji(workspace).map((e) => e.name)).toEqual(['party']);
    expect(JSON.stringify(contentJson(docs.get(page('Notes').id)!))).toContain('"customEmoji"');

    // The Dashboard's discussion: one thread, two comments, Alice mentioned.
    const dashboard = readThreads(docs.get(commentsDocId(page('Dashboard').id))!);
    expect(dashboard).toHaveLength(1);
    expect(dashboard[0]!.anchor).toEqual({ kind: 'page' });
    expect(dashboard[0]!.comments.map((c) => c.body)).toEqual([
      'Move Quick Adds to the right?',
      `Yes, <@${dashboard[0]!.comments[0]!.author}>`,
    ]);
    // Someone the integration can't see still has a name.
    const users = getUsersMap(workspace);
    expect(users.get(dashboard[0]!.comments[1]!.author)?.get('name')).toBe('Someone in Notion');

    // On a row: about its Status.
    const db = readDatabase(docs.get(page('Courses').id)!);
    const robotics = db.rows.find((r) => r.title === 'Robotics')!;
    const status = db.properties.find((p) => p.name === 'Status')!;
    expect(readThreads(docs.get(commentsDocId(robotics.id))!)[0]!.anchor).toEqual({
      kind: 'property',
      propertyId: status.id,
    });
  });

  it('carries on with a table when Notion keeps views to itself', async () => {
    const { client } = fakeNotion({ viewsForbidden: true });
    const { t, docs, page } = target();
    const report = await importNotionApi(client, t, { title: 'Notion' });
    expect(report.views).toBe(0);
    expect(report.warnings.join('\n')).toMatch(/didn't share its database views/);
    const db = readDatabase(docs.get(page('Courses').id)!);
    expect(db.views.filter((v) => v.viewSet === page('Courses').id).map((v) => v.type)).toEqual([
      'table',
    ]);
  });

  it('carries on without people when the integration may not read them', async () => {
    const { client } = fakeNotion({ usersForbidden: true });
    const { t } = target();
    const report = await importNotionApi(client, t, { title: 'Notion' });
    expect(report.rows).toBe(3);
    expect(report.warnings.join('\n')).toMatch(/People weren't imported/);
  });

  it('makes the person importing their own Notion user (what was theirs stays theirs)', async () => {
    const { client } = fakeNotion({ owner: ALICE });
    const { t, workspace, docs, page } = target();
    await importNotionApi(client, t, { title: 'Notion', self: { id: 'me-local' } });
    const db = readDatabase(docs.get(page('Courses').id)!);
    const teacher = db.properties.find((p) => p.name === 'Teacher')!;
    const robotics = db.rows.find((r) => r.title === 'Robotics')!;
    expect(robotics.values[teacher.id]).toEqual(['me-local']);
    expect(robotics.createdBy).toBe('me-local');
    // No second "Alice" is made: they're themselves.
    expect(listUsers(workspace).map((u) => u.name)).not.toContain('Alice');
  });

  it('keeps a report of what didn’t come across, by kind, with each page', async () => {
    const gone = nid(4040);
    // Vision's exams: more than Notion lists in a page (has_more), one not imported.
    const { client } = fakeNotion({
      change: (path, answer) => {
        if (path === `data_sources/${COURSES}/query`) {
          const json = structuredClone(answer.json) as { results: Record<string, unknown>[] };
          const vision = json.results.find((r) => r.id === VISION) as {
            properties: Record<string, unknown>;
          };
          vision.properties.Exams = { id: 'ex', type: 'relation', relation: [], has_more: true };
          return { ...answer, json };
        }
        if (path === `pages/${VISION}/properties/ex`) {
          return {
            status: 200,
            json: {
              object: 'list',
              results: [
                { object: 'property_item', type: 'relation', relation: { id: MIDTERM } },
                { object: 'property_item', type: 'relation', relation: { id: gone } },
              ],
              has_more: false,
              next_cursor: null,
            },
          };
        }
        return answer;
      },
    });
    const { t, page, workspace, docs } = target();
    const report = await importNotionApi(client, t, { title: 'Notion' });

    // The rest of the relation came from the property's own endpoint.
    const courses = readDatabase(docs.get(page('Courses').id)!);
    const exams = courses.properties.find((p) => p.name === 'Exams')!;
    const vision = courses.rows.find((r) => r.title === 'Vision')!;
    const midterm = readDatabase(docs.get(page('Exams').id)!).rows[0]!;
    expect(vision.values[exams.id]).toEqual([midterm.id]);

    // Each issue has its kind, and the page it was on (here and in Notion).
    const lost = report.issues!.find((i) => i.kind === 'value')!;
    expect(lost).toMatchObject({
      message: '“Exams” in “Courses”: links to pages that weren’t imported were left out',
      pageId: vision.id,
      title: 'Vision',
      count: 1,
    });
    expect(lost.sourceUrl).toMatch(/^https:\/\/www\.notion\.so\//);
    const kinds = groupIssues(report.issues!).map((g) => g.kind);
    expect(kinds).toContain('template');
    expect(kinds).toContain('property');
    expect(report.issues!.length).toBeGreaterThan(0);

    // Kept as a page under the import, listed last on it.
    const reportPage = page('Notion import report');
    expect(reportPage.parentId).toBe(report.rootId);
    const content = contentJson(docs.get(reportPage.id)!);
    expect(types(content)).toEqual(expect.arrayContaining(['heading', 'bulletList', 'mention']));
    expect(JSON.stringify(content)).toContain('Values that were left out');
    const root = contentJson(docs.get(report.rootId)!);
    expect(root.at(-1)).toMatchObject({ type: 'pageLink', attrs: { pageId: reportPage.id } });
    expect(listPages(workspace).filter((p) => p.title === 'Notion import report')).toHaveLength(1);

    // And as Markdown.
    const md = reportMarkdown({ source: 'Notion', ...report, issues: report.issues! });
    expect(md).toMatch(/^# Notion import report/);
    expect(md).toContain('## Values that were left out');
    expect(md).toMatch(
      / {2}- Vision \(\[open in Notion\]\(https:\/\/www\.notion\.so\/[0-9a-f]{32}\)\)/,
    );
  });

  it('notes people, files and time zones a value loses', async () => {
    const lost: string[] = [];
    const ctx = {
      rowOf: () => null,
      userOf: (id: string) => (id === 'u1' ? 'ada' : null),
      file: async () => null,
      lost: (what: string, p: { name: string }) => lost.push(`${what}:${p.name}`),
    };
    const person = { id: 'p', name: 'Owner', type: 'person', config: {} } as Property;
    const date = { id: 'd', name: 'Due', type: 'date', config: {} } as Property;
    const files = { id: 'f', name: 'Files', type: 'files', config: {} } as Property;
    expect(
      await cellValue(person, { type: 'people', people: [{ id: 'u1' }, { id: 'u2' }] }, ctx),
    ).toEqual({ value: ['ada'] });
    expect(
      await cellValue(
        date,
        { type: 'date', date: { start: '2026-12-21T10:00:00.000+05:30', time_zone: null } },
        ctx,
      ),
    ).toEqual({ value: { start: '2026-12-21T10:00' } });
    await cellValue(date, { type: 'date', date: { start: '2026-12-21' } }, ctx);
    await cellValue(
      files,
      { type: 'files', files: [{ name: 'a.pdf', file: { url: 'https://x/a.pdf' } }] },
      ctx,
    );
    expect(lost).toEqual(['person:Owner', 'timeZone:Due', 'file:Files']);
  });

  it('stops when cancelled', async () => {
    const { client } = fakeNotion();
    const { t } = target();
    const controller = new AbortController();
    controller.abort();
    await expect(
      importNotionApi(client, t, { title: 'Notion', signal: controller.signal }),
    ).rejects.toThrow(/cancelled/);
  });
});
