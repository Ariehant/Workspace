import { listPages } from '@workspace/core';
import { readDatabase } from '@workspace/database';
import { contentJson, type JSONContent } from '@workspace/editor';
import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import type { ImportTarget } from '../import';
import { blocks, type BlockContext } from './blocks';
import { NotionApiError, NotionClient } from './client';
import { importNotionApi, previewNotion } from './import';
import { formulaSource, planProperty } from './properties';
import { COURSES, block, fakeNotionAnswer, nid, sources, text } from './fixture';
import type { NotionPropertySchema } from './types';

const json = (data: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });

/** The fixture's Notion, through a fake fetch. */
function fakeNotion(options: { usersForbidden?: boolean } = {}) {
  const base = 'https://notion.test';
  const fetchFn = (async (input: string | URL | Request) => {
    const url = new URL(String(input));
    const answer = fakeNotionAnswer(url.pathname, { base, ...options });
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
    const progress: number[] = [];
    const report = await importNotionApi(client, t, {
      title: 'Notion',
      onProgress: (done) => progress.push(done),
    });
    expect(report).toMatchObject({ pages: 2, databases: 2, rows: 3 });
    expect(progress.at(-1)).toBe(5);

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
    expect(stored).toHaveLength(1);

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
  });

  it('carries on without people when the integration may not read them', async () => {
    const { client } = fakeNotion({ usersForbidden: true });
    const { t } = target();
    const report = await importNotionApi(client, t, { title: 'Notion' });
    expect(report.rows).toBe(3);
    expect(report.warnings.join('\n')).toMatch(/People weren't imported/);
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
