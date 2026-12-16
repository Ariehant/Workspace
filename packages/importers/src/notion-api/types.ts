/**
 * The parts of Notion's API objects (version 2026-12-01) an import reads. Loosely typed: a
 * field Notion adds or leaves out shouldn't break an import.
 */

export type NotionParent =
  | { type: 'workspace'; workspace: true }
  | { type: 'page_id'; page_id: string }
  | { type: 'database_id'; database_id: string }
  | { type: 'data_source_id'; data_source_id: string; database_id?: string }
  | { type: 'block_id'; block_id: string }
  | { type: string; [key: string]: unknown };

export interface NotionRichText {
  type: 'text' | 'mention' | 'equation';
  plain_text?: string;
  href?: string | null;
  annotations?: {
    bold?: boolean;
    italic?: boolean;
    strikethrough?: boolean;
    underline?: boolean;
    code?: boolean;
    color?: string;
  };
  text?: { content: string; link?: { url: string } | null };
  mention?: {
    type: string;
    page?: { id: string };
    database?: { id: string };
    user?: { id: string; name?: string | null };
    date?: { start: string; end?: string | null };
    link_mention?: { href: string; title?: string };
    link_preview?: { url: string };
    custom_emoji?: { id: string; name?: string; url?: string };
    [key: string]: unknown;
  };
  equation?: { expression: string };
}

export type NotionFile =
  | {
      type: 'file';
      file: { url: string; expiry_time?: string };
      name?: string;
      caption?: NotionRichText[];
    }
  | { type: 'external'; external: { url: string }; name?: string; caption?: NotionRichText[] }
  | { type: 'file_upload'; file_upload: { id: string }; name?: string; caption?: NotionRichText[] };

export type NotionIcon =
  | { type: 'emoji'; emoji: string }
  | { type: 'external'; external: { url: string } }
  | { type: 'file'; file: { url: string } }
  | { type: 'custom_emoji'; custom_emoji: { id: string; name?: string; url?: string } }
  | { type: 'icon'; icon: { name: string; color?: string } }
  | null;

export interface NotionPage {
  object: 'page';
  id: string;
  parent: NotionParent;
  url?: string;
  icon?: NotionIcon;
  cover?: NotionFile | null;
  in_trash?: boolean;
  archived?: boolean;
  is_template?: boolean;
  created_time?: string;
  last_edited_time?: string;
  properties: Record<string, NotionPropertyValue>;
}

export interface NotionPropertyValue {
  id: string;
  type: string;
  [key: string]: unknown;
}

export interface NotionDatabase {
  object: 'database';
  id: string;
  parent: NotionParent;
  title?: NotionRichText[];
  description?: NotionRichText[];
  icon?: NotionIcon;
  cover?: NotionFile | null;
  is_inline?: boolean;
  in_trash?: boolean;
  url?: string;
  data_sources?: { id: string; name?: string }[];
}

export interface NotionPropertySchema {
  id: string;
  name: string;
  type: string;
  description?: string | null;
  [key: string]: unknown;
}

export interface NotionDataSource {
  object: 'data_source';
  id: string;
  parent: NotionParent;
  database_parent?: NotionParent;
  title?: NotionRichText[];
  icon?: NotionIcon;
  properties: Record<string, NotionPropertySchema>;
  in_trash?: boolean;
  url?: string;
}

export interface NotionBlock {
  object: 'block';
  id: string;
  type: string;
  has_children?: boolean;
  in_trash?: boolean;
  [key: string]: unknown;
}

/** A block with its children fetched. */
export interface NotionBlockTree extends NotionBlock {
  children?: NotionBlockTree[];
}

export interface NotionUser {
  object: 'user';
  id: string;
  type?: 'person' | 'bot';
  name?: string | null;
  avatar_url?: string | null;
  person?: { email?: string };
}

/** What `POST /search` returns: pages and data sources (databases come with them). */
export type NotionSearchResult = NotionPage | NotionDataSource | NotionDatabase;

export const plainText = (rich: NotionRichText[] | undefined): string =>
  (rich ?? []).map((r) => r.plain_text ?? r.text?.content ?? '').join('');

/** Notion ids with dashes, lower case. */
export function notionId(raw: string): string {
  const hex = raw.replace(/-/g, '').toLowerCase();
  return /^[0-9a-f]{32}$/.test(hex)
    ? `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
    : raw;
}
