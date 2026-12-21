/**
 * Drill-down into a connected app, one level at a time (a repository → its branches → a
 * branch → its files…). Each app has a small adapter that knows its levels; what comes back
 * is the same node for every app, and the browse layer (`../browse.ts`) turns it into the
 * items the picker shows.
 */
import type { MailAccount, Plugin, PluginTool } from '@workspace/storage-remote';
import type { MailApi } from '@workspace/mail';

/** One level's thing, as an adapter sees it. */
export interface BrowseNode {
  /** The adapter's own kind (`repo`, `branch`, `folder`, `label`…); `cat` is a category. */
  n: string;
  /** What the adapter needs to open or read it again (owner, repo, folder id…). */
  d: Record<string, string>;
  title: string;
  subtitle: string;
  /** In a word or two ("branch", "folder", "email"). */
  type: string;
  url: string | null;
  /** It has things under it. */
  drillable: boolean;
  /** It can be tagged (a chip, AI context); a category ("Branches") is only opened. */
  taggable: boolean;
}

/** A node handed back to an adapter: its kind and data. */
export type NodeRef = Pick<BrowseNode, 'n' | 'd' | 'title' | 'url'>;

export interface ToolResult {
  text: string;
  /** Its structured answer, or its text read as JSON (null when it's neither). */
  json: unknown;
}

/** What an adapter may use: the app's read-only tools that are on, or its mail accounts. */
export interface BrowseEnv {
  plugin: Plugin;
  /** Read-only, listed and not turned off. */
  has(tool: string): boolean;
  /** Those tools, with their arguments' schemas (for the generic drill-down). */
  tools: readonly PluginTool[];
  /**
   * The person's connection to another app (by its directory key), if they have one: Google
   * Docs lists its documents with Google Drive.
   */
  sibling(catalogKey: string): BrowseEnv | null;
  /** Call a tool (`has` it first); throws when the app answers with an error. */
  call(tool: string, args: Record<string, unknown>): Promise<ToolResult>;
  /** Mail apps: the person's accounts with it. */
  accounts: MailAccount[];
  openMail(accountId: string): Promise<MailApi>;
}

export interface BrowseAdapter {
  /** The first level; `q` (when given) narrows it. */
  roots(env: BrowseEnv, q: string): Promise<BrowseNode[]>;
  /** What is under a node. */
  children(env: BrowseEnv, node: NodeRef, q: string): Promise<BrowseNode[]>;
  /** A node's contents as text (Markdown), capped; null to let the browse layer read it. */
  read?(env: BrowseEnv, node: NodeRef, cap: number): Promise<string | null>;
  /** Kinds whose children the adapter already narrowed by `q` (the rest are narrowed by title). */
  searches?: readonly string[];
}

/** A string field, trimmed; null when missing or empty. */
export const str = (v: unknown): string | null =>
  typeof v === 'string' && v.trim() ? v.trim() : typeof v === 'number' ? String(v) : null;

export const obj = (v: unknown): Record<string, unknown> =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};

/** The list in an answer: itself, or the first array under one of `keys` (or any key). */
export function listOf(value: unknown, keys: readonly string[] = []): Record<string, unknown>[] {
  const pick = (v: unknown, depth: number): unknown[] | null => {
    if (Array.isArray(v)) return v;
    if (!v || typeof v !== 'object' || depth > 2) return null;
    const o = v as Record<string, unknown>;
    for (const k of keys) {
      const found = pick(o[k], depth + 1);
      if (found) return found;
    }
    for (const k of Object.keys(o)) {
      if (Array.isArray(o[k])) return o[k] as unknown[];
    }
    return null;
  };
  return (pick(value, 0) ?? []).filter(
    (e): e is Record<string, unknown> => !!e && typeof e === 'object' && !Array.isArray(e),
  );
}

/** A tool's text as JSON: the whole of it, or the first part that is JSON. */
export function jsonFromText(text: string): unknown {
  const whole = text.trim();
  try {
    if (whole.startsWith('{') || whole.startsWith('[')) return JSON.parse(whole);
  } catch {
    // maybe several parts
  }
  for (const part of whole.split(/\n{2,}/)) {
    const t = part.trim();
    if (!t.startsWith('{') && !t.startsWith('[')) continue;
    try {
      return JSON.parse(t);
    } catch {
      // not this one
    }
  }
  return null;
}

/** A category node: opened, never tagged. */
export const category = (
  title: string,
  d: Record<string, string>,
  url: string | null = null,
): BrowseNode => ({
  n: 'cat',
  d,
  title,
  subtitle: '',
  type: 'category',
  url,
  drillable: true,
  taggable: false,
});

const day = (v: unknown) => {
  const s = str(v);
  return s && s.length >= 10 ? s.slice(0, 10) : null;
};
export { day };
