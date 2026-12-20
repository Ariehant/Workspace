/**
 * Google Docs, Sheets and Slides. Their MCP servers read a file but can't list files, so
 * the person's Google Drive connection lists them (by type); the app's own server opens
 * them: a spreadsheet's sheets and their values, a presentation's slides and their text, a
 * document's text.
 */
import { answerMarkdown } from '@workspace/core';
import {
  day,
  listOf,
  obj,
  str,
  type BrowseAdapter,
  type BrowseEnv,
  type BrowseNode,
  type NodeRef,
} from './types';

const PAGE = 50;
const ID = /^[\w-]{10,200}$/;
const quoted = (words: string) => `'${words.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`;

interface Kind {
  mime: string;
  /** What one is, in words. */
  type: string;
  /** Its address in the app. */
  url(id: string): string;
  /** The tool that opens one (its parts), if any. */
  opens: string | null;
}

const KINDS = {
  docs: {
    mime: 'application/vnd.google-apps.document',
    type: 'Google Doc',
    url: (id: string) => `https://docs.google.com/document/d/${id}/edit`,
    opens: null,
  },
  sheets: {
    mime: 'application/vnd.google-apps.spreadsheet',
    type: 'Google Sheet',
    url: (id: string) => `https://docs.google.com/spreadsheets/d/${id}/edit`,
    opens: 'get_spreadsheet',
  },
  slides: {
    mime: 'application/vnd.google-apps.presentation',
    type: 'Google Slides',
    url: (id: string) => `https://docs.google.com/presentation/d/${id}/edit`,
    opens: 'read_presentation',
  },
} satisfies Record<string, Kind>;

/** An answer's body: Google's tools put it under `content`. */
const body = (json: unknown) => {
  const o = obj(json);
  return 'content' in o ? obj(o.content) : o;
};

/** The person's files of one kind, through their Google Drive connection. */
async function files(env: BrowseEnv, kind: Kind, q: string): Promise<BrowseNode[]> {
  const drive = env.sibling('google-drive');
  if (!drive?.has('search_files')) return [];
  const words = q.trim();
  const query = `mimeType = ${quoted(kind.mime)} and trashed = false${
    words ? ` and title contains ${quoted(words)}` : ''
  }`;
  const { json } = await drive.call('search_files', { query, pageSize: PAGE });
  const drillable = !!kind.opens && env.has(kind.opens);
  return listOf(json, ['files', 'results', 'items']).flatMap((e) => {
    const id = str(e.id);
    const title = str(e.title) ?? str(e.name);
    if (!id || !title || !ID.test(id)) return [];
    return [
      {
        n: 'file',
        d: { id },
        title,
        subtitle: [kind.type, day(e.modifiedTime) ?? day(e.modifiedDate)]
          .filter(Boolean)
          .join(' · '),
        type: kind.type,
        url: kind.url(id),
        drillable,
        taggable: true,
      },
    ];
  });
}

// --- Sheets ---------------------------------------------------------------------------------

/** A sheet's name in a range (`'Q1 ''26'!A1:Z200`). */
const range = (sheet: string) => `'${sheet.replace(/'/g, "''")}'!A1:Z200`;

const tabsOf = (json: unknown) =>
  (Array.isArray(body(json).sheets) ? (body(json).sheets as unknown[]) : [])
    .map((s) => obj(obj(s).properties))
    .map((p) => ({ title: str(p.title), gid: str(p.sheetId) ?? '0' }))
    .filter((t): t is { title: string; gid: string } => !!t.title);

function table(json: unknown): string {
  const o = obj(json);
  const values = Array.isArray(o.values)
    ? o.values
    : Array.isArray(body(json).values)
      ? body(json).values
      : [];
  return (values as unknown[])
    .filter(Array.isArray)
    .map(
      (row) =>
        `| ${(row as unknown[]).map((c) => String(c ?? '').replace(/\|/g, '\\|')).join(' | ')} |`,
    )
    .join('\n');
}

// --- Slides ---------------------------------------------------------------------------------

/** The text on a slide (its shapes' and tables' text runs). */
function slideText(slide: unknown): string {
  const runs: string[] = [];
  const walk = (v: unknown) => {
    if (Array.isArray(v)) v.forEach(walk);
    else if (v && typeof v === 'object') {
      const o = v as Record<string, unknown>;
      const run = obj(o.textRun).content;
      if (typeof run === 'string') runs.push(run);
      for (const [k, child] of Object.entries(o)) if (k !== 'textRun') walk(child);
    }
  };
  walk(obj(slide).pageElements);
  return runs
    .join('')
    .replace(/\n{2,}/g, '\n')
    .trim();
}

const slidesOf = (json: unknown) =>
  (Array.isArray(body(json).slides) ? (body(json).slides as unknown[]) : []).map((s, i) => ({
    page: str(obj(s).objectId),
    text: slideText(s),
    i,
  }));

// --- The adapters ---------------------------------------------------------------------------

function googleFiles(key: keyof typeof KINDS): BrowseAdapter {
  const kind: Kind = KINDS[key];
  return {
    roots: (env, q) => files(env, kind, q),

    async children(env, node, q) {
      const id = node.d.id;
      if (node.n !== 'file' || !id || !kind.opens || !env.has(kind.opens)) return [];
      const words = q.trim().toLowerCase();
      if (key === 'sheets') {
        const { json } = await env.call('get_spreadsheet', {
          spreadsheetId: id,
          fields: ['sheets.properties'],
        });
        return tabsOf(json)
          .filter((t) => !words || t.title.toLowerCase().includes(words))
          .map((t) => ({
            n: 'sheet',
            d: { id, sheet: t.title },
            title: t.title,
            subtitle: 'Sheet',
            type: 'sheet',
            url: `${kind.url(id)}#gid=${encodeURIComponent(t.gid)}`,
            drillable: false,
            taggable: true,
          }));
      }
      const { json } = await env.call('read_presentation', { presentationId: id });
      return slidesOf(json)
        .filter((s) => s.page && (!words || s.text.toLowerCase().includes(words)))
        .map((s) => ({
          n: 'slide',
          d: { id, page: s.page! },
          title: s.text.split('\n')[0]?.slice(0, 120) || `Slide ${s.i + 1}`,
          subtitle: `Slide ${s.i + 1}`,
          type: 'slide',
          url: `${kind.url(id)}#slide=id.${encodeURIComponent(s.page!)}`,
          drillable: false,
          taggable: true,
        }));
    },

    async read(env, node: NodeRef, cap) {
      const id = node.d.id;
      if (!id) return null;
      const head = `# ${node.title}\n\n`;
      if (key === 'docs') {
        if (!env.has('read_doc')) return null;
        const { json, text } = await env.call('read_doc', { documentId: id });
        const content = obj(json).content;
        const words = typeof content === 'string' ? content : answerMarkdown(json, text);
        return (head + words).slice(0, cap);
      }
      if (key === 'sheets') {
        if (!env.has('get_values')) return null;
        let sheets = node.d.sheet ? [node.d.sheet] : [];
        if (!sheets.length && env.has('get_spreadsheet')) {
          const { json } = await env.call('get_spreadsheet', {
            spreadsheetId: id,
            fields: ['sheets.properties'],
          });
          sheets = tabsOf(json)
            .slice(0, 3)
            .map((t) => t.title);
        }
        const parts: string[] = [];
        for (const sheet of sheets) {
          const { json } = await env.call('get_values', { spreadsheetId: id, range: range(sheet) });
          parts.push(`## ${sheet}\n${table(json)}`);
        }
        return parts.length ? (head + parts.join('\n\n')).slice(0, cap) : null;
      }
      if (node.d.page && env.has('read_slide_page')) {
        const { json } = await env.call('read_slide_page', {
          presentationId: id,
          pageId: node.d.page,
        });
        return (head + slideText(body(json))).slice(0, cap);
      }
      if (!env.has('read_presentation')) return null;
      const { json } = await env.call('read_presentation', { presentationId: id });
      const text = slidesOf(json)
        .map((s) => `## Slide ${s.i + 1}\n${s.text}`)
        .join('\n\n');
      return (head + text).slice(0, cap);
    },
  };
}

export const googleDocs = googleFiles('docs');
export const googleSheets = googleFiles('sheets');
export const googleSlides = googleFiles('slides');
