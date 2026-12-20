/**
 * Drill-down from an app's recipe in the directory (`CatalogApp.browse.levels`): each level
 * names the tool that lists it and its arguments, filled from what was opened above it
 * (`$site.id`, `$project.key`). Levels whose tool the app doesn't list, or whose arguments
 * can't be filled, aren't shown. Only tools that read and are on are ever called.
 */
import { answerMarkdown, type BrowseLevel } from '@workspace/core';
import { foundIn, packTrail, unpackTrail, type Found, type Trail } from './items';
import {
  category,
  type BrowseAdapter,
  type BrowseEnv,
  type BrowseNode,
  type NodeRef,
} from './types';

const TOKEN = /\$([a-z][\w-]*)\.([\w.$-]+)|\$(q|now)\b/g;

interface Fill {
  q: string;
  now: string;
}

const field = (trail: Trail, kind: string, name: string): string | null => {
  for (let i = trail.length - 1; i >= 0; i--) {
    const [k, fields] = trail[i]!;
    if (k === kind && fields[name] !== undefined) return fields[name]!;
  }
  return null;
};

/**
 * A template filled in; undefined when a value it needs is missing. `$q` with nothing typed
 * leaves the argument out (`null`).
 */
export function fillTemplate(value: unknown, trail: Trail, fill: Fill): unknown {
  if (typeof value === 'string') {
    const whole = value.match(/^\$([a-z][\w-]*)\.([\w.$-]+)$/);
    if (whole) return field(trail, whole[1]!, whole[2]!) ?? undefined;
    if (value === '$q') return fill.q || null;
    if (value === '$now') return fill.now;
    let missing = false;
    const out = value.replace(TOKEN, (_m, kind?: string, name?: string, word?: string) => {
      if (word === 'q') return fill.q;
      if (word === 'now') return fill.now;
      const v = field(trail, kind!, name!);
      if (v === null) missing = true;
      return v ?? '';
    });
    return missing ? undefined : out;
  }
  if (Array.isArray(value)) {
    const out = value.map((v) => fillTemplate(v, trail, fill));
    return out.some((v) => v === undefined) ? undefined : out.filter((v) => v !== null);
  }
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      const filled = fillTemplate(v, trail, fill);
      if (filled === undefined) return undefined;
      if (filled !== null) out[k] = filled;
    }
    return out;
  }
  return value;
}

/** The same level again, for the things of its kind inside one (`recurse`). */
const inside = (level: BrowseLevel): BrowseLevel | null =>
  level.recurse ? { ...level, ...level.recurse } : null;

/** The levels under a level, with their addresses ("r" for the same level again). */
const under = (level: BrowseLevel): [string, BrowseLevel][] => {
  const out: [string, BrowseLevel][] = (level.children ?? []).map((c, i) => [String(i), c]);
  const again = inside(level);
  if (again) out.push(['r', again]);
  return out;
};

/** A level's address in the recipe ("0.2.r.r"), and back. */
const levelAt = (levels: readonly BrowseLevel[], path: string): BrowseLevel | null => {
  let found: BrowseLevel | null = null;
  for (const part of path.split('.')) {
    if (part === 'r') found = found ? inside(found) : null;
    else found = (found ? (found.children ?? []) : levels)[Number(part)] ?? null;
    if (!found) return null;
  }
  return found;
};

interface Ready {
  level: BrowseLevel;
  path: string;
  tool: string;
  args: Record<string, unknown>;
}

/** A level, if its tool is there and its arguments can be filled. */
function ready(
  env: BrowseEnv,
  level: BrowseLevel,
  path: string,
  trail: Trail,
  fill: Fill,
): Ready | null {
  const tool = level.tools.find((t) => env.has(t));
  if (!tool) return null;
  const args = fillTemplate(level.args ?? {}, trail, fill);
  if (args === undefined) return null;
  return { level, path, tool, args: args as Record<string, unknown> };
}

function readyAll(
  env: BrowseEnv,
  levels: readonly [string, BrowseLevel][],
  base: string,
  trail: Trail,
  fill: Fill,
): Ready[] {
  return levels
    .map(([at, level]) => ready(env, level, base ? `${base}.${at}` : at, trail, fill))
    .filter((r): r is Ready => r !== null);
}

const top = (levels: readonly BrowseLevel[]): [string, BrowseLevel][] =>
  levels.map((l, i) => [String(i), l]);

const opens = (level: BrowseLevel, found: Found) =>
  !level.openWhen || found.fields[level.openWhen.field] === level.openWhen.is;

function itemNode(env: BrowseEnv, r: Ready, found: Found, trail: Trail, fill: Fill): BrowseNode {
  const next: Trail = [...trail, [r.level.kind, found.fields]];
  const link = r.level.link ? fillTemplate(r.level.link, next, fill) : undefined;
  const drillable =
    opens(r.level, found) && readyAll(env, under(r.level), r.path, next, fill).length > 0;
  return {
    n: 'item',
    d: { r: '1', l: r.path, c: packTrail(next) },
    title: found.title,
    subtitle: found.subtitle,
    type: r.level.kind,
    url: found.url ?? (typeof link === 'string' && /^https?:\/\//.test(link) ? link : null),
    drillable,
    taggable: true,
  };
}

async function list(env: BrowseEnv, r: Ready, trail: Trail, fill: Fill): Promise<BrowseNode[]> {
  const result = await env.call(r.tool, r.args);
  const { list: keys, title, subtitle, url } = r.level;
  return foundIn(result, { list: keys, title, subtitle, url }).map((f) =>
    itemNode(env, r, f, trail, fill),
  );
}

const categoryNode = (r: Ready, trail: Trail): BrowseNode =>
  category(r.level.label, { r: '1', l: r.path, c: packTrail(trail) });

/** Several levels as categories; one level's things straight away. */
async function show(env: BrowseEnv, levels: Ready[], trail: Trail, fill: Fill) {
  if (levels.length === 1) return list(env, levels[0]!, trail, fill);
  return levels.map((r) => categoryNode(r, trail));
}

export function recipeAdapter(levels: readonly BrowseLevel[]): BrowseAdapter {
  const fillFor = (q: string): Fill => ({ q: q.trim(), now: new Date().toISOString() });
  return {
    async roots(env, q) {
      const fill = fillFor(q);
      return show(env, readyAll(env, top(levels), '', [], fill), [], fill);
    },

    async children(env, node, q) {
      const fill = fillFor(q);
      const trail = unpackTrail(node.d.c);
      const level = node.d.l ? levelAt(levels, node.d.l) : null;
      if (!level) return [];
      if (node.n === 'cat') {
        const r = ready(env, level, node.d.l!, trail, fill);
        return r ? list(env, r, trail, fill) : [];
      }
      return show(env, readyAll(env, under(level), node.d.l!, trail, fill), trail, fill);
    },

    async read(env, node: NodeRef, cap) {
      if (node.n !== 'item' || !node.d.l) return null;
      const level = levelAt(levels, node.d.l);
      const how = level?.read;
      const tool = how?.tools.find((t) => env.has(t));
      if (!how || !tool) return null;
      const args = fillTemplate(how.args, unpackTrail(node.d.c), fillFor(''));
      if (args === undefined) return null;
      const { json, text } = await env.call(tool, args as Record<string, unknown>);
      return answerMarkdown(json, text).slice(0, cap);
    },
  };
}
