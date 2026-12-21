/**
 * Things in an app's answer, for apps without code of their own: the longest list of objects
 * in it (structured content, or its text read as JSON), else its Markdown links. Each object
 * gives an id, a title, a line under it and a link, from the field names apps commonly use,
 * plus its short fields, kept so the next level can be opened with them (a team's `id`, an
 * issue's `key`).
 */
import { str, type ToolResult } from './types';

export interface Found {
  /** Short fields (ids, keys, names), by name; enough to open the next level with. */
  fields: Record<string, string>;
  title: string;
  subtitle: string;
  url: string | null;
}

/** Field names to try (dotted for nested: `fields.summary`, `start.dateTime`). */
export interface FieldHints {
  list?: readonly string[];
  title?: readonly string[];
  subtitle?: readonly string[];
  url?: readonly string[];
}

const TITLE = [
  'title',
  'name',
  'summary',
  'subject',
  'displayName',
  'display_name',
  'fullName',
  'full_name',
  'path_with_namespace',
  'identifier',
  'key',
];
/** A message's text, when it has no title. */
const BODY = ['plaintextBody', 'text', 'body', 'snippet', 'content'];
const SUBTITLE = ['identifier', 'state', 'status', 'type', 'kind', 'conversationType'];
const DATES = ['updated_at', 'updatedAt', 'updated', 'lastModified', 'modifiedTime', 'createTime'];
const URL = [
  'url',
  'html_url',
  'htmlUrl',
  'web_url',
  'webUrl',
  'permalink',
  'link',
  'htmlLink',
  'viewUrl',
  'href',
];
const MAX_FIELDS = 16;
const MAX_FIELD_CHARS = 300;

/** A value at a dotted path. */
export function at(o: Record<string, unknown>, path: string): unknown {
  let v: unknown = o;
  for (const part of path.split('.')) {
    if (!v || typeof v !== 'object' || Array.isArray(v)) return undefined;
    v = (v as Record<string, unknown>)[part];
  }
  return v;
}

const scalar = (v: unknown): string | null =>
  typeof v === 'string' ? (v.trim() ? v.trim() : null) : typeof v === 'number' ? String(v) : null;

const first = (o: Record<string, unknown>, names: readonly string[]) => {
  for (const n of names) {
    const v = scalar(at(o, n));
    if (v) return v;
  }
  return null;
};

const isObject = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === 'object' && !Array.isArray(v);

/** Arrays of objects in a value (to depth 3), with the key they were under. */
function arrays(v: unknown, key: string, depth: number, out: [string, unknown[]][]) {
  if (Array.isArray(v)) {
    if (v.some(isObject)) out.push([key, v]);
    return;
  }
  if (!isObject(v) || depth > 3) return;
  for (const [k, child] of Object.entries(v)) arrays(child, k, depth + 1, out);
}

/** The list of things in an answer: under one of `keys` if there is one, else the longest. */
export function listIn(json: unknown, keys: readonly string[] = []): Record<string, unknown>[] {
  const found: [string, unknown[]][] = [];
  arrays(json, '', 0, found);
  const preferred = found.find(([k]) => keys.includes(k));
  const pick = preferred ?? found.sort((a, b) => b[1].length - a[1].length)[0];
  return (pick?.[1] ?? []).filter(isObject);
}

const httpUrl = (v: string | null) => (v && /^https?:\/\//i.test(v) ? v : null);

/** One thing's fields, title, line and link; null when it has nothing to call it. */
export function foundOf(e: Record<string, unknown>, hints: FieldHints = {}): Found | null {
  const fields: Record<string, string> = {};
  for (const [k, v] of Object.entries(e)) {
    if (Object.keys(fields).length >= MAX_FIELDS) break;
    const s = scalar(v);
    if (s && s.length <= MAX_FIELD_CHARS && /^[\w.$-]{1,64}$/.test(k)) fields[k] = s;
  }
  // Nested names a hint asks for are kept under their dotted path.
  for (const path of [...(hints.title ?? []), ...(hints.subtitle ?? []), ...(hints.url ?? [])]) {
    const s = scalar(at(e, path));
    if (s && s.length <= MAX_FIELD_CHARS && path.includes('.')) fields[path] = s;
  }
  const body = first(e, BODY);
  const title =
    first(e, [...(hints.title ?? []), ...TITLE]) ??
    (body ? body.replace(/\s+/g, ' ').slice(0, 120) : null) ??
    first(e, ['id', 'gid', 'uuid', 'slug']);
  if (!title) return null;
  const date = first(e, DATES);
  const parts = [
    ...(hints.subtitle ?? []).map((n) => scalar(at(e, n))),
    ...SUBTITLE.map((n) => scalar(e[n])).filter((s) => s !== title),
    date && date.length >= 10 ? date.slice(0, 10) : null,
  ].filter((s): s is string => !!s && s.length <= 80);
  const subtitle = [...new Set(parts)].slice(0, 3).join(' · ');
  return { fields, title, subtitle, url: httpUrl(first(e, [...(hints.url ?? []), ...URL])) };
}

const LINK = /\[([^\]\n]{1,200})\]\((https?:\/\/[^)\s]{1,2000})\)/g;

/** The things in an answer (its list, else its Markdown links). */
export function foundIn(result: ToolResult, hints: FieldHints = {}): Found[] {
  const list = listIn(result.json, hints.list);
  if (list.length) {
    return list.map((e) => foundOf(e, hints)).filter((f): f is Found => f !== null);
  }
  const seen = new Set<string>();
  const out: Found[] = [];
  for (const m of result.text.matchAll(LINK)) {
    const url = m[2]!;
    if (seen.has(url)) continue;
    seen.add(url);
    out.push({ fields: { url }, title: m[1]!.trim(), subtitle: '', url });
  }
  return out;
}

/** Known values carried down a path: each opened thing's kind and short fields, nearest last. */
export type Trail = [kind: string, fields: Record<string, string>][];

const TRAIL_CHARS = 900;

/** A trail as it goes in a node (trimmed from the far end to stay small). */
export function packTrail(trail: Trail): string {
  let t = trail.map(([k, f]) => [k, idFields(f)] as const);
  let s = JSON.stringify(t);
  while (s.length > TRAIL_CHARS && t.length > 1) {
    t = t.slice(1);
    s = JSON.stringify(t);
  }
  return s.length > TRAIL_CHARS ? '[]' : s;
}

export function unpackTrail(s: string | undefined): Trail {
  try {
    const t = JSON.parse(s ?? '[]') as unknown;
    if (!Array.isArray(t)) return [];
    return t.filter(
      (e): e is [string, Record<string, string>] =>
        Array.isArray(e) && typeof e[0] === 'string' && isObject(e[1]),
    );
  } catch {
    return [];
  }
}

/** The fields worth carrying: ids, keys, slugs, numbers, names (short ones). */
function idFields(f: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(f)) {
    if (v.length > 120) continue;
    if (/(^|[_.])?(id|ids|key|gid|uuid|slug|number|iid|ts|identifier|name|url|path\w*)$/i.test(k)) {
      out[k] = v;
    }
  }
  return out;
}

export { str };
