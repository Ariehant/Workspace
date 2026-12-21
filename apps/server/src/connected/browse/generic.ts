/**
 * Drill-down for any app, from its tools alone (an app with no code or recipe of its own,
 * a custom MCP server): its read-only "list" tools that need nothing are its first level
 * (`list_teams` → Teams); a listed thing opens into the list tools whose arguments it (and
 * what was opened above it) can fill (`list_issues` with `teamId` → Issues), and is read
 * with a `get_<thing>` tool. Only tools that read and are on are ever called.
 */
import { answerMarkdown, type BrowseRecipe } from '@workspace/core';
import type { PluginTool } from '@workspace/storage-remote';
import { foundIn, packTrail, unpackTrail, type Found, type Trail } from './items';
import {
  category,
  type BrowseAdapter,
  type BrowseEnv,
  type BrowseNode,
  type NodeRef,
} from './types';

const MAX_CATEGORIES = 8;
const PAGE = 25;
const LIST_VERBS = new Set(['list', 'find', 'browse', 'enumerate']);
const PLURAL_VERBS = new Set(['get', 'fetch', 'search', 'query', 'read', 'retrieve']);
const READ_VERBS = new Set(['get', 'read', 'fetch', 'describe', 'view', 'show', 'retrieve']);
/** Who-am-I tools, never a list. */
const SELF = new Set(['me', 'self', 'whoami', 'profile', 'info', 'current', 'userinfo']);
const NOT_PLURAL = /(ss|us|is|status|details|settings|news|analytics|preferences)$/;
const PAGING = ['limit', 'pagesize', 'perpage', 'first', 'maxresults', 'count', 'top'];

/** A tool name's words, lower case (`getVisibleJiraProjects` → get visible jira projects). */
export function nameWords(name: string, vendor: readonly string[] = []): string[] {
  const words = name
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .split(/[\s_\-.]+/)
    .filter(Boolean)
    .map((w) => w.toLowerCase());
  // An app's own prefix (`slack_`, `asana_`, `notion-`) isn't part of what the tool does.
  while (words.length > 1 && vendor.includes(words[0]!)) words.shift();
  return words;
}

export const singular = (w: string) =>
  w.endsWith('ies')
    ? `${w.slice(0, -3)}y`
    : /(ss|sh|ch|x)es$/.test(w)
      ? w.slice(0, -2)
      : w.endsWith('s') && !NOT_PLURAL.test(w)
        ? w.slice(0, -1)
        : w;

const isPlural = (w: string) => w.endsWith('s') && !NOT_PLURAL.test(w);

interface ListTool {
  tool: PluginTool;
  label: string;
  /** What it lists, singular ("issue"). */
  kind: string;
}

/** A tool that lists things, and what (null for anything else). */
export function asList(tool: PluginTool, vendor: readonly string[]): ListTool | null {
  const words = nameWords(tool.name, vendor);
  const [verb, ...rest] = words;
  const things = rest.filter((w) => w !== 'all');
  if (!verb || things.length === 0 || things.some((w) => SELF.has(w))) return null;
  const last = things.at(-1)!;
  const lists = LIST_VERBS.has(verb) || (PLURAL_VERBS.has(verb) && isPlural(last));
  if (!lists) return null;
  const label = things.join(' ');
  return {
    tool,
    label: label.charAt(0).toUpperCase() + label.slice(1),
    kind: singular(last),
  };
}

const BARE = new Set([
  'id',
  'key',
  'gid',
  'uuid',
  'slug',
  'name',
  'title',
  'url',
  'number',
  'path',
]);
const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, '');

interface Resolved {
  value: string;
  /** It came from the thing being opened (not from one above it). */
  current: boolean;
}

/** A value for an argument named `param`, from the trail (nearest first). */
export function resolve(param: string, trail: Trail): Resolved | null {
  const p = norm(param);
  for (let i = trail.length - 1; i >= 0; i--) {
    const [kind, fields] = trail[i]!;
    const current = i === trail.length - 1;
    const k = norm(kind);
    // A field by the argument's own name (a message's `channel_id`), unless the name says
    // nothing of what it is the id of (`id`, `key`: only the thing being opened's).
    const byName = !BARE.has(p) && Object.entries(fields).find(([f]) => norm(f) === p);
    if (byName) return { value: byName[1], current };
    if (p === k) {
      const v = fields.id ?? fields.key ?? fields.gid ?? fields.slug ?? fields.uuid;
      if (v) return { value: v, current };
    }
    if (p.startsWith(k) && p.length > k.length) {
      const rest = p.slice(k.length);
      const field = Object.entries(fields).find(([f]) => norm(f) === rest);
      if (field) return { value: field[1], current };
    }
    // `parent_id`: what's inside the thing being opened.
    if (current && /^parent(id|key|gid|uuid)?$/.test(p)) {
      const v = fields.id ?? fields.key ?? fields.gid ?? fields.uuid;
      if (v) return { value: v, current };
    }
    if (current && BARE.has(p)) {
      const v =
        p === 'id'
          ? (fields.id ?? fields.gid ?? fields.uuid)
          : Object.entries(fields).find(([f]) => norm(f) === p)?.[1];
      if (v) return { value: v, current };
    }
  }
  return null;
}

type Schema = {
  properties?: Record<string, { type?: unknown; maximum?: unknown }>;
  required?: unknown;
};

/**
 * A tool's arguments from the trail: null when a required one can't be filled, or (with
 * `needCurrent`) when none comes from the thing being opened.
 */
export function fillArgs(
  tool: PluginTool,
  trail: Trail,
  needCurrent: boolean,
): Record<string, unknown> | null {
  return fillWith(tool, trail, needCurrent)?.args ?? null;
}

function fillWith(
  tool: PluginTool,
  trail: Trail,
  needCurrent: boolean,
): { args: Record<string, unknown>; fromCurrent: string[] } | null {
  const schema = tool.inputSchema as Schema;
  const props = schema.properties ?? {};
  const required = Array.isArray(schema.required) ? (schema.required as string[]) : [];
  const args: Record<string, unknown> = {};
  const fromCurrent: string[] = [];
  for (const [name, prop] of Object.entries(props)) {
    const found = resolve(name, trail);
    const numeric = prop?.type === 'integer' || prop?.type === 'number';
    if (found) {
      if (numeric) {
        const n = Number(found.value);
        if (!Number.isFinite(n)) continue;
        args[name] = n;
      } else if (prop?.type === undefined || prop.type === 'string') {
        args[name] = found.value;
      } else continue;
      if (found.current) fromCurrent.push(name);
    } else if (numeric && PAGING.includes(norm(name))) {
      const max = typeof prop.maximum === 'number' ? prop.maximum : PAGE;
      args[name] = Math.min(PAGE, max);
    }
  }
  if (required.some((r) => !(r in args))) return null;
  if (needCurrent && fromCurrent.length === 0) return null;
  return { args, fromCurrent };
}

const vendorOf = (env: BrowseEnv) =>
  [
    ...(env.plugin.catalogKey ?? '').split('-'),
    ...env.plugin.name.toLowerCase().split(/\W+/),
  ].filter((w) => w.length > 1);

const usable = (env: BrowseEnv) =>
  env.tools.filter((t) => t.name !== 'search' && t.name !== 'fetch');

/** The categories under a thing (or, with an empty trail, an app's first level). */
function categoriesFor(env: BrowseEnv, trail: Trail, hints: BrowseRecipe | undefined) {
  const vendor = vendorOf(env);
  const lists = usable(env)
    .map((t) => asList(t, vendor))
    .filter((l): l is ListTool => l !== null);
  const top = trail.length === 0;
  // The hinted first level, in order (all lists when the app has none of them, as when it
  // renamed its tools).
  const hinted =
    top && hints?.roots?.length
      ? hints.roots.flatMap((name) => lists.filter((l) => l.tool.name === name))
      : [];
  const ordered = hinted.length ? hinted : lists;
  const out: { list: ListTool; args: Record<string, unknown> }[] = [];
  const labels = new Set<string>();
  for (const list of ordered) {
    const filled = fillWith(list.tool, trail, !top);
    if (!filled) continue;
    const { args } = filled;
    // A thing lists its own kind only as what's inside it (a page's pages, by `page_id` or
    // `parent_id`), never as its siblings (an issue's team's issues).
    const kind = trail.at(-1)?.[0];
    if (
      !top &&
      kind === list.kind &&
      !filled.fromCurrent.some((p) => norm(p).startsWith(norm(kind)) || /parent/i.test(p))
    ) {
      continue;
    }
    // `parent_id` is the parent of the same kind (a page's pages): a team's id isn't a page's.
    const parentOnly = filled.fromCurrent.every((p) => /^parent/i.test(p));
    if (!top && parentOnly && kind !== list.kind) continue;
    const label = hints?.labels?.[list.tool.name] ?? list.label;
    if (labels.has(label)) continue;
    labels.add(label);
    out.push({ list: { ...list, label }, args });
    if (out.length >= MAX_CATEGORIES) break;
  }
  return out;
}

const categoryNode = (
  c: { list: ListTool; args: Record<string, unknown> },
  trail: Trail,
): BrowseNode =>
  category(c.list.label, {
    g: '1',
    t: c.list.tool.name,
    a: JSON.stringify(c.args).slice(0, 600),
    k: c.list.kind,
    c: packTrail(trail),
  });

function itemNode(
  env: BrowseEnv,
  found: Found,
  kind: string,
  trail: Trail,
  hints: BrowseRecipe | undefined,
): BrowseNode {
  const next: Trail = [...trail, [kind, found.fields]];
  const drillable = categoriesFor(env, next, hints).length > 0;
  return {
    n: 'item',
    d: { g: '1', k: kind, c: packTrail(next) },
    title: found.title,
    subtitle: found.subtitle,
    type: kind,
    url: found.url,
    drillable,
    taggable: true,
  };
}

async function listed(
  env: BrowseEnv,
  tool: string,
  args: Record<string, unknown>,
  kind: string,
  trail: Trail,
  hints: BrowseRecipe | undefined,
) {
  const result = await env.call(tool, args);
  return foundIn(result).map((f) => itemNode(env, f, kind, trail, hints));
}

/** The generic drill-down, with an app's hints (if it has any). */
export function genericAdapter(hints?: BrowseRecipe): BrowseAdapter {
  return {
    async roots(env) {
      return categoriesFor(env, [], hints).map((c) => categoryNode(c, []));
    },

    async children(env, node) {
      const trail = unpackTrail(node.d.c);
      if (node.n === 'cat' && node.d.t) {
        if (!env.has(node.d.t)) return [];
        const args = JSON.parse(node.d.a || '{}') as Record<string, unknown>;
        return listed(env, node.d.t, args, node.d.k || 'item', trail, hints);
      }
      const cats = categoriesFor(env, trail, hints);
      // One list under it: its things straight away.
      if (cats.length === 1) {
        const [only] = cats;
        return listed(env, only!.list.tool.name, only!.args, only!.list.kind, trail, hints);
      }
      return cats.map((c) => categoryNode(c, trail));
    },

    async read(env, node: NodeRef, cap) {
      if (node.n !== 'item') return null;
      const trail = unpackTrail(node.d.c);
      const kind = node.d.k ?? '';
      const vendor = vendorOf(env);
      for (const tool of usable(env)) {
        const [verb, ...rest] = nameWords(tool.name, vendor);
        if (!verb || !READ_VERBS.has(verb) || !rest.includes(kind) || isPlural(rest.at(-1)!)) {
          continue;
        }
        const args = fillArgs(tool, trail, true);
        if (!args) continue;
        const { json, text } = await env.call(tool.name, args);
        return answerMarkdown(json, text).slice(0, cap);
      }
      return null;
    },
  };
}
