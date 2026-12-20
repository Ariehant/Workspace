/**
 * Drill-down into a person's connected apps (Google Chat–style smart chips, for the
 * integrations picker, chips and AI context): an app's first level, then whatever is under
 * a thing, one level at a time, until the person tags what they want at any level.
 *
 * Every level is the same item search gives (`ConnectedItem`), plus its `path` from the app
 * down, whether it can be opened (`drillable`) and tagged (`taggable`). The id is opaque and
 * holds what the app's adapter (`browse/*.ts`) needs to open or read it again; the plugin it
 * names is checked against the person's own connections on every call.
 */
import { answerMarkdown, catalogApp, previewFrom } from '@workspace/core';
import type { MailAccount, Plugin } from '@workspace/storage-remote';
import type { ServerContext } from '../context';
import { mailProvider } from '../mail/service';
import { PluginError } from '../plugins/client';
import { drive } from './browse/drive';
import { googleDocs, googleSheets, googleSlides } from './browse/google';
import { genericAdapter } from './browse/generic';
import { github } from './browse/github';
import { mail } from './browse/mail';
import { notion } from './browse/notion';
import { recipeAdapter } from './browse/recipe';
import { jsonFromText, type BrowseAdapter, type BrowseEnv, type BrowseNode } from './browse/types';
import {
  connectedPlugins,
  decodeRef,
  encodeRef,
  readLink,
  reason,
  withTimeout,
  type ConnectedFailure,
  type ConnectedGroup,
  type ConnectedItem,
  type NodeItemRef,
} from './search';
import { messageText } from './text';

export const BROWSE_TIMEOUT_MS = 4000;
const PER_LEVEL = 50;

const ADAPTERS: Record<string, BrowseAdapter> = {
  github,
  'google-drive': drive,
  'google-docs': googleDocs,
  'google-sheets': googleSheets,
  'google-slides': googleSlides,
  notion,
};

/**
 * An app's recipe, falling back to the generic drill-down when the recipe has nothing to
 * show (the app named its tools differently): each node says which made it.
 */
function withFallback(primary: BrowseAdapter, fallback: BrowseAdapter): BrowseAdapter {
  const generic = (node: { d: Record<string, string> }) => node.d.g === '1';
  return {
    async roots(env, q) {
      const first = await primary.roots(env, q).catch(() => []);
      return first.length ? first : fallback.roots(env, q);
    },
    children: (env, node, q) =>
      generic(node) ? fallback.children(env, node, q) : primary.children(env, node, q),
    read: (env, node, cap) =>
      (generic(node) ? fallback.read : primary.read)?.(env, node, cap) ?? Promise.resolve(null),
  };
}

const made = new Map<string, BrowseAdapter>();

/**
 * The app's drill-down: its own code (GitHub, Drive, Notion, mail), else its recipe in the
 * directory, else the generic one from its tools, so every app (a custom MCP server too) can
 * be opened level by level.
 */
export function adapterFor(plugin: Plugin): BrowseAdapter {
  if (mailProvider(plugin)) return mail;
  const key = plugin.catalogKey ?? '';
  if (ADAPTERS[key]) return ADAPTERS[key];
  const cached = made.get(key);
  if (cached) return cached;
  const recipe = catalogApp(key)?.browse;
  const generic = genericAdapter(recipe);
  const adapter = recipe?.levels?.length
    ? withFallback(recipeAdapter(recipe.levels), generic)
    : generic;
  made.set(key, adapter);
  return adapter;
}

type Connected = { plugin: Plugin; accounts: MailAccount[] };

function envFor(
  ctx: ServerContext,
  workspaceId: string,
  userId: string,
  plugin: Plugin,
  accounts: MailAccount[],
  others: readonly Connected[] = [],
): BrowseEnv {
  const tools = plugin.tools.filter((t) => t.readOnly && !plugin.disabledTools.includes(t.name));
  const on = new Set(tools.map((t) => t.name));
  return {
    plugin,
    accounts,
    tools,
    has: (tool) => on.has(tool),
    sibling(catalogKey) {
      const other = others.find(
        (c) => c.plugin.catalogKey === catalogKey && c.plugin.id !== plugin.id,
      );
      return other ? envFor(ctx, workspaceId, userId, other.plugin, other.accounts) : null;
    },
    async call(tool, args) {
      // Only tools that read, that the app lists and that are on: never anything that writes.
      if (!on.has(tool)) throw new PluginError(`${plugin.name} can’t list this`, 'refused');
      const answer = await withTimeout(
        ctx.plugins.call(workspaceId, plugin.id, userId, tool, args),
        BROWSE_TIMEOUT_MS,
      );
      if (answer.isError) throw new Error(answer.text.slice(0, 200) || 'It failed');
      return { text: answer.text, json: answer.structured ?? jsonFromText(answer.text) };
    },
    async openMail(accountId) {
      if (!accounts.some((a) => a.id === accountId)) {
        throw new PluginError('That account isn’t connected', 'not_found');
      }
      return (await ctx.mail.open(workspaceId, userId, accountId)).api;
    },
  };
}

/** A node as an item, under `parentPath`. */
function toItem(
  plugin: Plugin,
  node: BrowseNode,
  parentPath: string[],
  parentLabel: string | null,
): ConnectedItem {
  const path = [...parentPath, node.title];
  const ref: NodeItemRef = {
    k: 'node',
    p: plugin.id,
    n: node.n,
    d: node.d,
    t: node.title,
    y: node.type,
    s: node.subtitle,
    u: node.url,
    path,
    pl: parentLabel,
    dr: node.drillable ? 1 : 0,
    tg: node.taggable ? 1 : 0,
  };
  return {
    id: encodeRef(ref),
    type: node.type,
    title: node.title,
    subtitle: node.subtitle,
    url: node.url,
    path,
    parent: parentLabel,
    drillable: node.drillable,
    taggable: node.taggable,
  };
}

/** An item rebuilt from its id (for previews and chips). */
export const nodeItem = (id: string, ref: NodeItemRef): ConnectedItem => ({
  id,
  type: ref.y,
  title: ref.t,
  subtitle: ref.s,
  url: ref.u,
  path: ref.path,
  parent: ref.pl,
  drillable: ref.dr === 1,
  taggable: ref.tg === 1,
});

const narrow = (nodes: BrowseNode[], q: string) => {
  const words = q.trim().toLowerCase();
  if (!words) return nodes;
  return nodes.filter((n) => `${n.title} ${n.subtitle}`.toLowerCase().includes(words));
};

/**
 * One level of a person's connected apps. Without `parent`: each app's first level (the
 * apps `only` names), grouped by app. With `parent` (an item's id): what is under it.
 */
export async function browseConnected(
  ctx: ServerContext,
  workspaceId: string,
  userId: string,
  options: { parent?: string; app?: string; plugin?: string; q?: string },
): Promise<{ groups: ConnectedGroup[]; failed: ConnectedFailure[]; browsed: Plugin[] }> {
  const q = options.q?.trim() ?? '';
  const connected = await connectedPlugins(ctx, workspaceId, userId);
  if (options.parent) {
    const decoded = decodeRef(options.parent);
    const ref = decoded?.k === 'node' ? decoded : null;
    const found = ref && connected.find((c) => c.plugin.id === ref.p);
    const adapter = found && adapterFor(found.plugin);
    if (!ref || !found || !adapter || ref.dr !== 1) return { groups: [], failed: [], browsed: [] };
    const { plugin, accounts } = found;
    const env = envFor(ctx, workspaceId, userId, plugin, accounts, connected);
    try {
      const nodes = await withTimeout(
        adapter.children(env, { n: ref.n, d: ref.d, title: ref.t, url: ref.u }, q),
        BROWSE_TIMEOUT_MS,
      );
      const shown = adapter.searches?.includes(ref.n) ? nodes : narrow(nodes, q);
      const label = ref.n === 'cat' ? ref.pl : ref.t;
      return {
        groups: [
          {
            pluginId: plugin.id,
            app: plugin.name,
            catalogKey: plugin.catalogKey,
            items: shown.slice(0, PER_LEVEL).map((n) => toItem(plugin, n, ref.path, label)),
          },
        ],
        failed: [],
        browsed: [plugin],
      };
    } catch (error) {
      return {
        groups: [],
        failed: [{ pluginId: plugin.id, app: plugin.name, message: reason(error) }],
        browsed: [plugin],
      };
    }
  }

  const runs = connected
    .filter(({ plugin }) => {
      if (options.plugin && plugin.id !== options.plugin) return false;
      if (options.app) {
        if (options.app === 'mail') return !!mailProvider(plugin);
        return plugin.catalogKey === options.app;
      }
      return true;
    })
    .flatMap(({ plugin, accounts }) => {
      const adapter = adapterFor(plugin);
      return adapter ? [{ plugin, accounts, adapter }] : [];
    });
  const settled = await Promise.allSettled(
    runs.map(({ plugin, accounts, adapter }) =>
      withTimeout(
        adapter.roots(envFor(ctx, workspaceId, userId, plugin, accounts, connected), q),
        BROWSE_TIMEOUT_MS,
      ),
    ),
  );
  const groups: ConnectedGroup[] = [];
  const failed: ConnectedFailure[] = [];
  for (const [i, outcome] of settled.entries()) {
    const { plugin, adapter } = runs[i]!;
    if (outcome.status === 'rejected') {
      failed.push({ pluginId: plugin.id, app: plugin.name, message: reason(outcome.reason) });
      continue;
    }
    const shown = adapter.searches?.includes('root') ? outcome.value : narrow(outcome.value, q);
    if (shown.length === 0) continue;
    groups.push({
      pluginId: plugin.id,
      app: plugin.name,
      catalogKey: plugin.catalogKey,
      items: shown.slice(0, PER_LEVEL).map((n) => toItem(plugin, n, [plugin.name], null)),
    });
  }
  return { groups, failed, browsed: runs.map((r) => r.plugin) };
}

async function withEnv(ctx: ServerContext, workspaceId: string, userId: string, ref: NodeItemRef) {
  const connected = await connectedPlugins(ctx, workspaceId, userId);
  const found = connected.find((c) => c.plugin.id === ref.p);
  if (!found) return null;
  return {
    adapter: adapterFor(found.plugin),
    env: envFor(ctx, workspaceId, userId, found.plugin, found.accounts, connected),
  };
}

/**
 * A drilled-to thing's contents as text, for an AI app: the app's own reading (a file, a
 * thread, a branch's latest commits), else its link read with the app, else what is under
 * it as a list. Throws (with a reason) when none of these works.
 */
export async function nodeText(
  ctx: ServerContext,
  workspaceId: string,
  userId: string,
  ref: NodeItemRef,
  cap: number,
): Promise<string> {
  const open = await withEnv(ctx, workspaceId, userId, ref);
  if (!open) throw new PluginError('That app isn’t connected', 'not_found');
  const { adapter, env } = open;
  const node = { n: ref.n, d: ref.d, title: ref.t, url: ref.u };
  const own = adapter.read
    ? await withTimeout(adapter.read(env, node, cap), BROWSE_TIMEOUT_MS)
    : null;
  if (own) return own;
  if (ref.u && !mailProvider(env.plugin)) {
    const answer = await readLink(ctx, workspaceId, userId, env.plugin, ref.u).catch(() => null);
    if (answer) return answerMarkdown(answer.structured, answer.text).slice(0, cap);
  }
  if (ref.dr === 1) {
    const under = await withTimeout(adapter.children(env, node, ''), BROWSE_TIMEOUT_MS);
    const lines = under
      .slice(0, PER_LEVEL)
      .map(
        (n) => `- ${n.title}${n.subtitle ? ` — ${n.subtitle}` : ''}${n.url ? ` (${n.url})` : ''}`,
      );
    return [`# ${ref.path.join(' › ')}`, ...(lines.length ? lines : ['(empty)'])]
      .join('\n')
      .slice(0, cap);
  }
  throw new Error(`${env.plugin.name} can’t read this`);
}

/** A short line for a drilled-to thing's hover card (null when there is nothing more to say). */
export async function nodeSnippet(
  ctx: ServerContext,
  workspaceId: string,
  userId: string,
  ref: NodeItemRef,
): Promise<string | null> {
  const open = await withEnv(ctx, workspaceId, userId, ref);
  if (!open) return null;
  const { env } = open;
  try {
    if ((ref.n === 'thread' || ref.n === 'message') && ref.d.a && ref.d.h) {
      const api = await env.openMail(ref.d.a);
      const thread = await withTimeout(api.thread(ref.d.h), BROWSE_TIMEOUT_MS);
      const m = thread.messages.find((x) => x.id === ref.d.m) ?? thread.messages.at(-1);
      return (m ? messageText(m) : '').slice(0, 280) || null;
    }
    if (ref.u && !mailProvider(env.plugin)) {
      const answer = await readLink(ctx, workspaceId, userId, env.plugin, ref.u);
      const read = answer && previewFrom(answer.structured, answer.text);
      return read?.description?.slice(0, 280) || null;
    }
  } catch {
    // The card still shows the thing and its path; only the snippet is missing.
  }
  return null;
}
