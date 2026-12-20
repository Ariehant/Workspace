/**
 * One way to find things in a person's connected apps, whatever the app: each app answers
 * through an adapter (an MCP app's search tools, a mail account's search), all at once, and
 * what comes back is the same small shape for every app: a title, what it is, one line about
 * it and its link. Never the app's raw answer, ids or tool schemas.
 *
 * - `searchConnected`: the apps searched together, grouped by app (each given a few seconds).
 * - `previewItem`: a found thing (or a pasted link an app owns) as a hover card.
 * - `contextOf`: found things' contents as text, for an AI app (capped).
 */
import {
  answerMarkdown,
  catalogApp,
  foundItems,
  previewCallFor,
  previewFrom,
  searchArgs,
  searchToolsFor,
} from '@workspace/core';
import type { MailAccount, Plugin } from '@workspace/storage-remote';
import type { ServerContext } from '../context';
import { audit } from './audit';
import { nodeItem, nodeSnippet, nodeText } from './browse';
import { day, messageText, threadText } from './text';
import { mailProvider } from '../mail/service';
import { PluginError } from '../plugins/client';
import { mayUse } from '../plugins/run';

/** A thing found in an app, as every app shows it. */
export interface ConnectedItem {
  /** Opaque: hand it back to preview or read it; never shown. */
  id: string;
  /** What it is, in a word or two ("issue", "Google Doc", "email"). */
  type: string;
  title: string;
  /** One line about it ("Pull request #12 · owner/repo · open"). */
  subtitle: string;
  url: string | null;
  /** Drill-down only: where it is, from the app down (`GitHub › AReX-Drone › Branches › main`). */
  path?: string[];
  /** Drill-down only: the thing it is in, for a short label (`AReX-Drone`), when there is one. */
  parent?: string | null;
  /** Drill-down only: it has things under it. */
  drillable?: boolean;
  /** Drill-down only: it can be tagged (false for a category such as "Branches"). */
  taggable?: boolean;
}

export interface ConnectedGroup {
  pluginId: string;
  app: string;
  catalogKey: string | null;
  items: ConnectedItem[];
}

export interface ConnectedFailure {
  pluginId: string;
  app: string;
  message: string;
}

/** A drilled-to thing: the adapter's kind and data, how it shows, and where it is. */
export interface NodeItemRef {
  k: 'node';
  p: string;
  n: string;
  d: Record<string, string>;
  t: string;
  y: string;
  s: string;
  u: string | null;
  path: string[];
  /** The label of the thing it is in (null at an app's first level). */
  pl: string | null;
  dr: 0 | 1;
  tg: 0 | 1;
}

/** What an item's id holds: which app, and how to read it again. */
type ItemRef =
  | { k: 'mcp'; p: string; u: string | null; t: string; y: string; s: string }
  | { k: 'mail'; p: string; a: string; h: string; t: string; s: string; u: string | null }
  | NodeItemRef;

export const SEARCH_TIMEOUT_MS = 4000;
const PREVIEW_TIMEOUT_MS = 5000;
const PER_APP = 8;
/** How much of one thing an AI app gets, and of everything asked for at once. */
const CONTEXT_ITEM_CHARS = 8000;
const CONTEXT_TOTAL_CHARS = 30_000;

export const encodeRef = (ref: ItemRef) => Buffer.from(JSON.stringify(ref)).toString('base64url');

export function decodeRef(id: string): ItemRef | null {
  try {
    const ref = JSON.parse(Buffer.from(id, 'base64url').toString('utf8')) as ItemRef;
    if (!ref || typeof ref.p !== 'string') return null;
    if (ref.k === 'mcp' || ref.k === 'mail') return ref;
    if (
      ref.k === 'node' &&
      typeof ref.n === 'string' &&
      ref.d &&
      typeof ref.d === 'object' &&
      Object.values(ref.d).every((v) => typeof v === 'string') &&
      Array.isArray(ref.path) &&
      ref.path.every((v) => typeof v === 'string')
    )
      return ref;
  } catch {
    // not one of ours
  }
  return null;
}

export function withTimeout<T>(work: Promise<T>, ms: number): Promise<T> {
  return Promise.race([
    work,
    new Promise<never>((_, reject) =>
      setTimeout(() => reject(new PluginError('It took too long', 'failing')), ms).unref(),
    ),
  ]);
}

export const reason = (error: unknown) =>
  error instanceof Error ? error.message.slice(0, 200) : 'It failed';

/** Is this plugin connected for this person (or open to everyone)? */
export async function connectedPlugins(
  ctx: Pick<ServerContext, 'store'>,
  workspaceId: string,
  userId: string,
) {
  const mine = new Map(
    (await ctx.store.plugins.connectionsFor(workspaceId, userId)).map((c) => [c.pluginId, c]),
  );
  const mail = await ctx.store.mailAccounts.list(workspaceId, userId);
  const out: { plugin: Plugin; accounts: MailAccount[] }[] = [];
  for (const p of await ctx.store.plugins.list(workspaceId)) {
    if (!(await mayUse(ctx, p, userId))) continue;
    if (mailProvider(p)) {
      const accounts = mail.filter((a) => a.pluginId === p.id && a.status === 'connected');
      if (accounts.length) out.push({ plugin: p, accounts });
      continue;
    }
    const connected =
      p.auth === 'none' ? p.status === 'connected' : mine.get(p.id)?.status === 'connected';
    if (connected) out.push({ plugin: p, accounts: [] });
  }
  return out;
}

/** A Gmail thread's address in Gmail on the web (Outlook's needs a message id it doesn't list). */
const mailUrl = (plugin: Plugin, account: MailAccount, threadId: string) =>
  mailProvider(plugin) === 'gmail'
    ? `https://mail.google.com/mail/u/${encodeURIComponent(account.email)}/#all/${encodeURIComponent(threadId)}`
    : null;

/** Search one MCP app with each of its search tools; partial answers still count. */
async function searchMcp(
  ctx: ServerContext,
  workspaceId: string,
  userId: string,
  plugin: Plugin,
  q: string,
): Promise<ConnectedItem[] | null> {
  const recipes = searchToolsFor(catalogApp(plugin.catalogKey), plugin.tools, plugin.disabledTools);
  if (recipes.length === 0) return null;
  const fallbackKind = catalogApp(plugin.catalogKey)?.kind;
  const settled = await Promise.allSettled(
    recipes.map((how) =>
      withTimeout(
        ctx.plugins.call(workspaceId, plugin.id, userId, how.tool, searchArgs(how, q)),
        SEARCH_TIMEOUT_MS,
      ),
    ),
  );
  const items: ConnectedItem[] = [];
  const seen = new Set<string>();
  let firstError: unknown = null;
  for (const [i, outcome] of settled.entries()) {
    const how = recipes[i]!;
    if (outcome.status === 'rejected' || outcome.value.isError) {
      firstError ??=
        outcome.status === 'rejected'
          ? outcome.reason
          : new Error(outcome.value.text.slice(0, 200) || 'It failed');
      continue;
    }
    for (const f of foundItems(
      outcome.value.structured,
      outcome.value.text,
      PER_APP,
      how.itemUrl,
      how.kind ?? fallbackKind,
    )) {
      const key = f.url ?? `${f.kind}:${f.title}`;
      if (seen.has(key)) continue;
      seen.add(key);
      items.push({
        id: encodeRef({
          k: 'mcp',
          p: plugin.id,
          u: f.url,
          t: f.title,
          y: f.kind,
          s: f.subtitle,
        }),
        type: f.kind,
        title: f.title,
        subtitle: f.subtitle,
        url: f.url,
      });
    }
  }
  if (items.length === 0 && firstError) throw firstError;
  return items.slice(0, PER_APP * 2);
}

/** Search a person's accounts with one mail app. */
async function searchMail(
  ctx: ServerContext,
  workspaceId: string,
  userId: string,
  plugin: Plugin,
  accounts: MailAccount[],
  q: string,
): Promise<ConnectedItem[]> {
  const settled = await Promise.allSettled(
    accounts.map(async (account) => {
      const { api } = await ctx.mail.open(workspaceId, userId, account.id);
      const page = await withTimeout(api.threads({ query: q, limit: PER_APP }), SEARCH_TIMEOUT_MS);
      return { account, threads: page.threads };
    }),
  );
  const items: ConnectedItem[] = [];
  let firstError: unknown = null;
  for (const outcome of settled) {
    if (outcome.status === 'rejected') {
      firstError ??= outcome.reason;
      continue;
    }
    const { account, threads } = outcome.value;
    for (const t of threads) {
      const from = t.from[0];
      const who = from ? from.name || from.email : null;
      const subtitle = [
        'Email',
        who && `from ${who}`,
        day(t.date),
        accounts.length > 1 ? account.email : null,
      ]
        .filter(Boolean)
        .join(' · ');
      const title = t.subject.trim() || '(no subject)';
      const url = mailUrl(plugin, account, t.id);
      items.push({
        id: encodeRef({
          k: 'mail',
          p: plugin.id,
          a: account.id,
          h: t.id,
          t: title,
          s: subtitle,
          u: url,
        }),
        type: 'email',
        title,
        subtitle,
        url,
      });
    }
  }
  if (items.length === 0 && firstError) throw firstError;
  return items.slice(0, PER_APP * 2);
}

/**
 * Search a person's connected apps at once, grouped by app. `only`: one app (its id), or a
 * kind of app (a directory key such as `github`, or `mail` for every mail app).
 */
export async function searchConnected(
  ctx: ServerContext,
  workspaceId: string,
  userId: string,
  q: string,
  only?: { plugin?: string; app?: string },
): Promise<{ groups: ConnectedGroup[]; failed: ConnectedFailure[]; searched: Plugin[] }> {
  const candidates = (await connectedPlugins(ctx, workspaceId, userId)).filter(({ plugin }) => {
    if (only?.plugin && plugin.id !== only.plugin) return false;
    if (only?.app) {
      if (only.app === 'mail') return !!mailProvider(plugin);
      return plugin.catalogKey === only.app;
    }
    return true;
  });
  const runs = candidates
    .map(({ plugin, accounts }) => {
      if (mailProvider(plugin)) {
        return { plugin, work: () => searchMail(ctx, workspaceId, userId, plugin, accounts, q) };
      }
      const can = searchToolsFor(catalogApp(plugin.catalogKey), plugin.tools, plugin.disabledTools);
      if (can.length === 0) return null;
      return { plugin, work: () => searchMcp(ctx, workspaceId, userId, plugin, q) };
    })
    .filter((r): r is NonNullable<typeof r> => r !== null);
  const settled = await Promise.allSettled(runs.map((r) => r.work()));
  const groups: ConnectedGroup[] = [];
  const failed: ConnectedFailure[] = [];
  for (const [i, outcome] of settled.entries()) {
    const { plugin } = runs[i]!;
    if (outcome.status === 'rejected') {
      failed.push({ pluginId: plugin.id, app: plugin.name, message: reason(outcome.reason) });
      continue;
    }
    if (!outcome.value || outcome.value.length === 0) continue;
    groups.push({
      pluginId: plugin.id,
      app: plugin.name,
      catalogKey: plugin.catalogKey,
      items: outcome.value,
    });
  }
  return { groups, failed, searched: runs.map((r) => r.plugin) };
}

/** A hover card for a found thing. */
export interface ConnectedPreview {
  pluginId: string;
  app: string;
  catalogKey: string | null;
  item: ConnectedItem;
  snippet: string | null;
}

/** The plugin an item belongs to, if this person may still read it. */
async function pluginFor(ctx: ServerContext, workspaceId: string, userId: string, id: string) {
  const plugin = await ctx.store.plugins.get(workspaceId, id);
  if (!plugin || !(await mayUse(ctx, plugin, userId))) return null;
  return plugin;
}

/** Read a link with the connected app it belongs to (a tool that only reads). */
export async function readLink(
  ctx: ServerContext,
  workspaceId: string,
  userId: string,
  plugin: Plugin,
  url: string,
) {
  const how = previewCallFor(
    catalogApp(plugin.catalogKey),
    plugin.url,
    url,
    plugin.tools,
    plugin.disabledTools,
  );
  if (!how) return null;
  const answer = await withTimeout(
    ctx.plugins.call(workspaceId, plugin.id, userId, how.tool, how.args),
    PREVIEW_TIMEOUT_MS,
  );
  return answer.isError ? null : answer;
}

/** A found thing as a hover card. */
export async function previewItem(
  ctx: ServerContext,
  workspaceId: string,
  userId: string,
  id: string,
): Promise<ConnectedPreview | null> {
  const ref = decodeRef(id);
  if (!ref) return null;
  const plugin = await pluginFor(ctx, workspaceId, userId, ref.p);
  if (!plugin) return null;
  const base = { pluginId: plugin.id, app: plugin.name, catalogKey: plugin.catalogKey };
  if (ref.k === 'node') {
    const snippet = await nodeSnippet(ctx, workspaceId, userId, ref);
    return { ...base, item: nodeItem(id, ref), snippet };
  }
  if (ref.k === 'mail') {
    const item = { id, type: 'email', title: ref.t, subtitle: ref.s, url: ref.u };
    try {
      const { api } = await ctx.mail.open(workspaceId, userId, ref.a);
      const thread = await withTimeout(api.thread(ref.h), PREVIEW_TIMEOUT_MS);
      const last = thread.messages.at(-1);
      return { ...base, item, snippet: (last ? messageText(last) : '').slice(0, 280) || null };
    } catch {
      // The card still shows what was found; only its snippet is missing.
      return { ...base, item, snippet: null };
    }
  }
  const item = { id, type: ref.y, title: ref.t, subtitle: ref.s, url: ref.u };
  if (!ref.u) return { ...base, item, snippet: null };
  try {
    const answer = await readLink(ctx, workspaceId, userId, plugin, ref.u);
    const read = answer && previewFrom(answer.structured, answer.text);
    return { ...base, item, snippet: read?.description?.slice(0, 280) || null };
  } catch (error) {
    if (error instanceof PluginError) return { ...base, item, snippet: null };
    throw error;
  }
}

/**
 * A pasted link an app this person has connected owns, as an item (to make a chip): read
 * with that app; null when none of their apps can.
 */
export async function resolveLink(
  ctx: ServerContext,
  workspaceId: string,
  userId: string,
  url: string,
): Promise<ConnectedPreview | null> {
  if (!/^https?:\/\//i.test(url)) return null;
  for (const { plugin } of await connectedPlugins(ctx, workspaceId, userId)) {
    if (mailProvider(plugin)) continue;
    const app = catalogApp(plugin.catalogKey);
    if (!previewCallFor(app, plugin.url, url, plugin.tools, plugin.disabledTools)) continue;
    try {
      const answer = await readLink(ctx, workspaceId, userId, plugin, url);
      const read = answer && previewFrom(answer.structured, answer.text);
      if (!read) return null;
      const found = foundItems(answer.structured, answer.text, 1, undefined, app?.kind)[0];
      const type = found?.kind ?? app?.kind ?? 'link';
      const subtitle = found?.subtitle ?? `${plugin.name} ${type}`;
      const id = encodeRef({ k: 'mcp', p: plugin.id, u: url, t: read.title, y: type, s: subtitle });
      return {
        pluginId: plugin.id,
        app: plugin.name,
        catalogKey: plugin.catalogKey,
        item: { id, type, title: read.title, subtitle, url },
        snippet: read.description?.slice(0, 280) || null,
      };
    } catch (error) {
      if (error instanceof PluginError) return null;
      throw error;
    }
  }
  return null;
}

export interface ContextEntry {
  /** The id it was asked for. */
  id: string;
  pluginId: string;
  app: string;
  title: string;
  url: string | null;
  /** Drilled-to things: where it is, from the app down. */
  path?: string[];
  /** Its contents as text (Markdown), capped; null when it couldn't be read. */
  text: string | null;
  error?: string;
}

/** Found things' contents as text, for an AI app: each capped, and all of them together. */
export async function contextOf(
  ctx: ServerContext,
  workspaceId: string,
  userId: string,
  ids: string[],
): Promise<{ entries: ContextEntry[]; plugins: Plugin[] }> {
  const entries: ContextEntry[] = [];
  const plugins: Plugin[] = [];
  let left = CONTEXT_TOTAL_CHARS;
  for (const id of ids) {
    const ref = decodeRef(id);
    if (!ref) continue;
    const plugin = await pluginFor(ctx, workspaceId, userId, ref.p);
    if (!plugin) continue;
    if (!plugins.some((p) => p.id === plugin.id)) plugins.push(plugin);
    const entry: ContextEntry = {
      id,
      pluginId: plugin.id,
      app: plugin.name,
      title: ref.t,
      url: ref.u,
      ...(ref.k === 'node' && { path: ref.path }),
      text: null,
    };
    const cap = Math.min(CONTEXT_ITEM_CHARS, left);
    try {
      if (cap <= 0) {
        entry.error = 'Left out: the context is full';
      } else if (ref.k === 'node') {
        entry.text = await nodeText(ctx, workspaceId, userId, ref, cap);
      } else if (ref.k === 'mail') {
        const { api } = await ctx.mail.open(workspaceId, userId, ref.a);
        entry.text = threadText(await withTimeout(api.thread(ref.h), PREVIEW_TIMEOUT_MS), cap);
      } else if (ref.u) {
        const answer = await readLink(ctx, workspaceId, userId, plugin, ref.u);
        if (answer) entry.text = answerMarkdown(answer.structured, answer.text).slice(0, cap);
        else entry.error = `${plugin.name} can’t read this link`;
      } else {
        entry.error = 'It has no link to read';
      }
    } catch (error) {
      entry.error = reason(error);
    }
    left -= entry.text?.length ?? 0;
    entries.push(entry);
  }
  return { entries, plugins };
}

/**
 * Found things' contents for an AI app, as `userId` with their own connections, and a line
 * in their Activity for each app something was read from (a refused or failed read gave
 * the AI nothing, so it isn't logged).
 */
export async function contextForAi(
  ctx: ServerContext,
  workspaceId: string,
  userId: string,
  ids: string[],
): Promise<ContextEntry[]> {
  const { entries, plugins } = await contextOf(ctx, workspaceId, userId, ids);
  for (const plugin of plugins) {
    const titles = entries
      .filter((e) => e.pluginId === plugin.id && e.text !== null)
      .map((e) => e.title);
    if (titles.length === 0) continue;
    await audit(ctx, {
      plugin,
      userId,
      action: 'context',
      detail: `Read for AI: ${titles.join(', ')}`,
    });
  }
  return entries;
}
