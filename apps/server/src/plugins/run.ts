/**
 * Running an integration (plugin) call from a button or an automation: as a person (who
 * pressed it, or who made the automation), with their access and their own connected
 * account. They must be allowed the integration (its "usable by") and the tool must be on;
 * the page's title, properties and content are read as them, and the answer is written back
 * as them (an automation's edits are its bot's, on its maker's access, as its other edits
 * are).
 */
import {
  ApiEditRefused,
  ApiView,
  RouteTable,
  rememberRow,
  type ApiClient,
  type ApiHost,
} from '@workspace/api-core';
import { markdownRoutes } from '@workspace/api-core/content';
import type { PluginArg, PluginCall } from '@workspace/core';
import { cellText, cellValue, readProperties, setCell, type Property } from '@workspace/database';
import type { Plugin } from '@workspace/storage-remote';
import type { ServerContext } from '../context';
import { EditRefused } from '../docs-edit';
import { serverApiHost } from '../api/host';
import { PluginError, type ToolAnswer } from './client';

const API_VERSION = '2022-06-28';
const routes = new RouteTable();
markdownRoutes(routes.router);

/** Who a call acts as: the person, and (automations) the bot its edits are by. */
export interface Actor {
  userId: string;
  /** An automation's bot (its edits are the bot's, on the person's access). */
  botId?: string;
}

/** May this person use the plugin? (Owners and admins always; members if it's shared.) */
export async function mayUse(
  ctx: Pick<ServerContext, 'store'>,
  plugin: Plugin,
  userId: string,
): Promise<boolean> {
  const role = await ctx.store.roleOf(plugin.workspaceId, userId);
  if (role === 'owner' || role === 'admin') return true;
  return role === 'member' && plugin.usableBy === 'members';
}

/** Why this call can't run (the plugin, the person, the tool), or null. */
export async function callProblem(
  ctx: Pick<ServerContext, 'store'>,
  workspaceId: string,
  call: PluginCall,
  userId: string,
): Promise<string | null> {
  const plugin = await ctx.store.plugins.get(workspaceId, call.pluginId);
  if (!plugin) return 'This integration was removed';
  if (!(await mayUse(ctx, plugin, userId))) {
    return `Only ${plugin.usableBy === 'admins' ? 'owners and admins' : 'members'} may use ${plugin.name}`;
  }
  if (!plugin.tools.some((t) => t.name === call.tool))
    return `${plugin.name} has no tool ${call.tool}`;
  if (plugin.disabledTools.includes(call.tool))
    return `${call.tool} is turned off for ${plugin.name}`;
  return null;
}

/** The text a cell gives a tool: numbers and checkboxes as they are, else display text. */
function argFromCell(
  row: Parameters<typeof cellValue>[0],
  property: Property,
  users: Map<string, string>,
) {
  const value = cellValue(row, property);
  if (property.type === 'number' && typeof value === 'number') return value;
  if (property.type === 'checkbox') return value === true;
  return cellText(row, property, { users });
}

/** A tool's answer as a value of `property` (null when it can't be one). */
function valueFor(property: Property, text: string): unknown {
  const t = text.trim();
  switch (property.type) {
    case 'number': {
      const n = Number(t);
      return t && Number.isFinite(n) ? n : null;
    }
    case 'checkbox':
      return /^(true|yes|1)$/i.test(t);
    case 'text':
    case 'url':
    case 'email':
    case 'phone':
    case 'title':
      return t.slice(0, 2000);
    default:
      return null;
  }
}

/**
 * Run a call about a page (`pageId`: a page or a database row; null for a scheduled run,
 * when only fixed arguments have a value). Throws `PluginError` when it can't run or the
 * tool says it failed.
 */
export async function runPluginCall(
  ctx: Pick<ServerContext, 'store' | 'access' | 'docs' | 'config' | 'plugins'>,
  workspaceId: string,
  call: PluginCall,
  pageId: string | null,
  actor: Actor,
  /** The doc the page must be in (a button's: its page, or its row's database). */
  within: string | null = null,
): Promise<ToolAnswer> {
  const problem = await callProblem(ctx, workspaceId, call, actor.userId);
  if (problem) throw new PluginError(problem, 'not_found');

  const access = await ctx.access.workspace(workspaceId);
  if (!access.isMember(actor.userId)) throw new PluginError('Not a member', 'not_found');
  const user = await ctx.store.accounts.userById(actor.userId);
  const base = serverApiHost(ctx);
  const editAs = actor.botId ? { as: actor.userId, userId: actor.botId } : { userId: actor.userId };
  // Edits by the bot when it's an automation's (on its maker's access).
  const host: ApiHost = {
    ...base,
    async edit(ws, docId, _userId, change, scope) {
      try {
        const { result } = await ctx.docs.edit(ws, docId, editAs, change, { scope });
        return result;
      } catch (error) {
        if (error instanceof EditRefused) throw new ApiEditRefused(error.message);
        throw error;
      }
    },
  };
  const client: ApiClient = {
    id: actor.userId,
    workspaceId,
    name: user?.name ?? 'Someone',
    icon: null,
    capabilities: {
      readContent: true,
      updateContent: true,
      insertContent: true,
      readComments: false,
      insertComments: false,
      userInfo: 'noEmail',
    },
  };
  const view = new ApiView(host, client, API_VERSION, access);
  await view.prepare();
  const route = async (method: string, path: string, body?: unknown) => {
    const found = routes.match(method, path)!;
    return (await found.handler({ api: view, params: found.params, query: {}, body })) as {
      markdown: string;
    };
  };

  // A row of the doc it's in: found there (the search index may not have it yet).
  if (pageId && within && pageId !== within) rememberRow(pageId, within);
  const located = pageId ? await view.find(pageId) : null;
  if (pageId && !located) throw new PluginError('The page is gone', 'not_found');
  if (within && located) {
    const docId = located.kind === 'row' ? located.database.id : located.id;
    if (docId !== within) throw new PluginError('The page isn’t there', 'not_found');
  }
  const row = located?.kind === 'row' ? located : null;
  const properties = row ? readProperties(row.database.db) : [];
  const users = new Map((await base.people(workspaceId)).map((p) => [p.id, p.name]));

  const resolve = async (arg: PluginArg): Promise<unknown> => {
    switch (arg.kind) {
      case 'fixed':
        return arg.value;
      case 'title':
        if (!located) return null;
        return located.kind === 'row' ? located.row.title : located.meta.title;
      case 'property': {
        const property = properties.find((p) => p.id === arg.propertyId);
        return row && property ? argFromCell(row.row, property, users) : null;
      }
      case 'content':
        return located && located.kind !== 'database'
          ? (await route('GET', `/pages/${located.id}/markdown`)).markdown
          : null;
      case 'url':
        return located ? `${ctx.config.publicUrl}/w/${workspaceId}#page=${located.id}` : null;
    }
  };
  const args: Record<string, unknown> = {};
  for (const [name, arg] of Object.entries(call.arguments ?? {})) {
    const value = await resolve(arg);
    if (value !== null && value !== undefined && value !== '') args[name] = value;
  }

  const answer = await ctx.plugins.call(workspaceId, call.pluginId, actor.userId, call.tool, args);
  if (answer.isError) {
    throw new PluginError(`${call.tool} failed: ${answer.text.slice(0, 300)}`, 'failing');
  }

  const output = call.output ?? { kind: 'none' };
  if (output.kind === 'append' && located && located.kind !== 'database' && answer.text.trim()) {
    await route('PATCH', `/pages/${located.id}/markdown`, {
      markdown: answer.text.slice(0, 50_000),
      mode: 'append',
    });
  } else if (output.kind === 'property' && row) {
    const property = properties.find((p) => p.id === output.propertyId);
    const value = property ? valueFor(property, answer.text) : null;
    if (property && value !== null) {
      const by = actor.botId ?? actor.userId;
      try {
        await ctx.docs.edit(workspaceId, row.database.id, editAs, (doc) => {
          setCell(doc, row.id, property.id, value, by);
        });
      } catch (error) {
        if (error instanceof EditRefused) throw new PluginError('Not allowed to edit', 'failing');
        throw error;
      }
    }
  }
  return answer;
}
