/**
 * Notion blocks (from the API, children fetched) → the editor's JSON. Tolerant, unlike the
 * `/v1` API's own `blocksIn`: what doesn't map becomes the nearest thing we have, or a note
 * on the page, and a line in the report; nothing throws.
 */
import type { JSONContent } from '@workspace/editor';
import type { ImportIssueKind } from '../report';
import { notionId, plainText, type NotionBlockTree, type NotionRichText } from './types';

export interface BlockContext {
  /** Our id for a Notion page or database that's being imported (null: not shared). */
  idOf(notionId: string): string | null;
  /** Our id for a Notion user (null: unknown). */
  userOf(notionUserId: string): string | null;
  /** A Notion file (hosted or external), stored: its file id, or null. */
  file(url: string, name: string, hosted: boolean): Promise<string | null>;
  /** A database block on this page (`child_database`): the node to put there. */
  database(blockId: string): JSONContent | null;
  /** A line in the report, about this page (of a kind: content, unless said). */
  warn(message: string, kind?: ImportIssueKind): void;
  /**
   * A synced block's shared content (by the original block's id): its id, kept the first
   * time and reused for the copies. Absent: the content goes in place.
   */
  synced?(originalBlockId: string, content: JSONContent[]): string | null;
  /** The workspace's custom emoji for a Notion one (its name and image), if it came across. */
  customEmoji?(notionEmojiId: string): { name: string; fileId: string } | null;
  /** Where the page is, for warnings. */
  where: string;
}

const TEXT_COLORS = new Set([
  'gray',
  'brown',
  'orange',
  'yellow',
  'green',
  'blue',
  'purple',
  'pink',
  'red',
]);
const colorName = (c: unknown): string | null => {
  if (typeof c !== 'string' || c === 'default') return null;
  const base = c.replace(/_background$/, '');
  return TEXT_COLORS.has(base) ? c : null;
};

const LANGUAGES: Record<string, string> = {
  'plain text': 'plaintext',
  'c++': 'cpp',
  'c#': 'csharp',
  shell: 'bash',
  'objective-c': 'objectivec',
  'f#': 'fsharp',
  'visual basic': 'vbnet',
  'java/c/c++/c#': 'java',
  markup: 'xml',
  html: 'xml',
};
const language = (raw: unknown) => {
  const name = typeof raw === 'string' ? raw.toLowerCase() : 'plain text';
  return LANGUAGES[name] ?? name.replace(/\s+/g, '');
};

type Marks = NonNullable<JSONContent['marks']>;

function marksOf(r: NotionRichText, href: string | null): Marks | undefined {
  const marks: Marks = [];
  const a = r.annotations ?? {};
  if (a.bold) marks.push({ type: 'bold' });
  if (a.italic) marks.push({ type: 'italic' });
  if (a.strikethrough) marks.push({ type: 'strike' });
  if (a.underline) marks.push({ type: 'underline' });
  if (a.code) marks.push({ type: 'code' });
  const color = colorName(a.color);
  if (color) marks.push({ type: 'color', attrs: { color } });
  if (href) marks.push({ type: 'link', attrs: { href } });
  return marks.length ? marks : undefined;
}

/** A mention type, for the report ("template_mention" → "Template"). */
const mentionName = (type: string | undefined) => {
  const name = (type ?? 'other').replace(/_mention$/, '').replace(/_/g, ' ');
  return name[0]!.toUpperCase() + name.slice(1);
};

/** A link to a Notion page (notion.so/…-<id>): the id. */
const NOTION_LINK =
  /^https?:\/\/(?:www\.)?notion\.(?:so|site)\/(?:[^?#]*?)([0-9a-f]{32})(?:[?#].*)?$/i;

/** Rich text → inline content. */
export function richText(rich: NotionRichText[] | undefined, ctx: BlockContext): JSONContent[] {
  const out: JSONContent[] = [];
  const text = (s: string, marks?: Marks) => {
    s.split('\n').forEach((part, n) => {
      if (n > 0) out.push({ type: 'hardBreak' });
      if (part) out.push({ type: 'text', text: part, ...(marks && { marks }) });
    });
  };
  for (const r of rich ?? []) {
    if (r.type === 'equation' && r.equation) {
      out.push({ type: 'inlineMath', attrs: { latex: r.equation.expression } });
      continue;
    }
    if (r.type === 'mention' && r.mention) {
      const m = r.mention;
      const target = m.page?.id ?? m.database?.id;
      if ((m.type === 'page' || m.type === 'database') && target) {
        const id = ctx.idOf(notionId(target));
        if (id) out.push({ type: 'mention', attrs: { kind: 'page', pageId: id } });
        else {
          text(r.plain_text ?? '', marksOf(r, null));
          ctx.warn('Mentions of pages that weren’t imported became plain text', 'link');
        }
        continue;
      }
      if (m.type === 'user' && m.user) {
        const id = ctx.userOf(m.user.id);
        if (id) out.push({ type: 'mention', attrs: { kind: 'person', userId: id } });
        else {
          text(r.plain_text ?? '', marksOf(r, null));
          ctx.warn('Mentions of people who weren’t imported became plain text');
        }
        continue;
      }
      if (m.type === 'custom_emoji' && m.custom_emoji) {
        const emoji = ctx.customEmoji?.(m.custom_emoji.id) ?? null;
        if (emoji) out.push({ type: 'customEmoji', attrs: emoji });
        else {
          text(r.plain_text ?? `:${m.custom_emoji.name ?? 'emoji'}:`, marksOf(r, null));
          ctx.warn('Custom emoji that weren’t imported became their names');
        }
        continue;
      }
      if (m.type === 'date' && m.date && /^\d{4}-\d{2}-\d{2}/.test(m.date.start)) {
        out.push({
          type: 'mention',
          attrs: { kind: 'date', date: m.date.start.slice(0, 10), reminder: false },
        });
        continue;
      }
      if (m.type === 'link_mention' && m.link_mention?.href) {
        out.push({
          type: 'mention',
          attrs: {
            kind: 'link',
            url: m.link_mention.href,
            title: m.link_mention.title ?? null,
          },
        });
        continue;
      }
      const href = m.link_preview?.url ?? r.href ?? null;
      text(r.plain_text ?? '', marksOf(r, href && /^https?:/.test(href) ? href : null));
      if (!m.link_preview?.url) {
        ctx.warn(`${mentionName(m.type)} mentions became plain text`);
      }
      continue;
    }
    const content = r.text?.content ?? r.plain_text ?? '';
    const link = r.text?.link?.url ?? r.href ?? null;
    const page = link ? NOTION_LINK.exec(link) : null;
    const pageId = page ? ctx.idOf(notionId(page[1]!)) : null;
    const href = pageId
      ? `workspace://page/${pageId}`
      : link && /^(https?:|mailto:)/.test(link)
        ? link
        : null;
    text(content, marksOf(r, href));
  }
  return out;
}

const paragraph = (inline: JSONContent[], color?: string | null): JSONContent => ({
  type: 'paragraph',
  ...(color ? { attrs: { color } } : {}),
  ...(inline.length ? { content: inline } : {}),
});

const textOnly = (inline: JSONContent[]) => inline.filter((n) => n.type === 'text');

/** A file block's or property's file: where it is, its name. */
function fileOf(value: Record<string, unknown>): { url: string; hosted: boolean } | null {
  const hosted = (value.file as { url?: string } | undefined)?.url;
  if (hosted) return { url: hosted, hosted: true };
  const external = (value.external as { url?: string } | undefined)?.url;
  if (external) return { url: external, hosted: false };
  return null;
}

const nameFromUrl = (url: string) => {
  try {
    return decodeURIComponent(new URL(url).pathname.split('/').pop() || 'file');
  } catch {
    return 'file';
  }
};

const VIDEO_SITES = /(?:youtube\.com|youtu\.be|vimeo\.com|loom\.com)\//i;

/** Notion's blocks → editor nodes (list items next to each other become one list). */
export async function blocks(
  list: readonly NotionBlockTree[],
  ctx: BlockContext,
): Promise<JSONContent[]> {
  const out: JSONContent[] = [];
  const pushItem = (kind: 'bulletList' | 'orderedList' | 'taskList', item: JSONContent) => {
    const last = out[out.length - 1];
    if (last?.type === kind) last.content!.push(item);
    else out.push({ type: kind, content: [item] });
  };
  for (const block of list) {
    if (block.in_trash) continue;
    const type = block.type;
    const value = (block[type] ?? {}) as Record<string, unknown>;
    const rich = () => richText(value.rich_text as NotionRichText[] | undefined, ctx);
    const kids = () => blocks(block.children ?? [], ctx);
    const color = colorName(value.color);
    switch (type) {
      case 'paragraph':
        out.push(paragraph(rich(), color), ...(await kids()));
        break;
      case 'heading_1':
      case 'heading_2':
      case 'heading_3':
      case 'heading_4': {
        const level = Math.min(3, Number(type.slice(-1)));
        if (type === 'heading_4') ctx.warn('Level 4 headings became level 3 headings');
        if (value.is_toggleable) {
          const inner = await kids();
          out.push({
            type: 'details',
            ...(color ? { attrs: { color } } : {}),
            content: [
              { type: 'detailsSummary', attrs: { level }, content: textOnly(rich()) },
              { type: 'detailsContent', content: inner.length ? inner : [paragraph([])] },
            ],
          });
        } else {
          const inline = rich();
          out.push(
            {
              type: 'heading',
              attrs: { level, ...(color ? { color } : {}) },
              ...(inline.length ? { content: inline } : {}),
            },
            ...(await kids()),
          );
        }
        break;
      }
      case 'bulleted_list_item':
      case 'numbered_list_item':
        pushItem(type === 'bulleted_list_item' ? 'bulletList' : 'orderedList', {
          type: 'listItem',
          content: [paragraph(rich(), color), ...(await kids())],
        });
        break;
      case 'to_do':
        pushItem('taskList', {
          type: 'taskItem',
          attrs: { checked: value.checked === true },
          content: [paragraph(rich(), color), ...(await kids())],
        });
        break;
      case 'toggle': {
        const inner = await kids();
        out.push({
          type: 'details',
          ...(color ? { attrs: { color } } : {}),
          content: [
            { type: 'detailsSummary', content: textOnly(rich()) },
            { type: 'detailsContent', content: inner.length ? inner : [paragraph([])] },
          ],
        });
        break;
      }
      case 'quote':
        out.push({
          type: 'blockquote',
          ...(color ? { attrs: { color } } : {}),
          content: [paragraph(rich()), ...(await kids())],
        });
        break;
      case 'callout': {
        const icon = value.icon as { type?: string; emoji?: string } | null | undefined;
        out.push({
          type: 'callout',
          attrs: {
            icon: icon?.type === 'emoji' && icon.emoji ? icon.emoji : '💡',
            ...(color ? { color } : {}),
          },
          content: [paragraph(rich()), ...(await kids())],
        });
        break;
      }
      case 'code': {
        const code = rich()
          .map((n) => (n.type === 'hardBreak' ? '\n' : (n.text ?? '')))
          .join('');
        const caption = plainText(value.caption as NotionRichText[] | undefined);
        out.push({
          type: 'codeBlock',
          attrs: { language: language(value.language), ...(caption ? { caption } : {}) },
          ...(code ? { content: [{ type: 'text', text: code }] } : {}),
        });
        break;
      }
      case 'divider':
        out.push({ type: 'horizontalRule' });
        break;
      case 'equation':
        out.push({ type: 'blockMath', attrs: { latex: String(value.expression ?? '') } });
        break;
      case 'table': {
        const header = value.has_column_header === true;
        const rows = (block.children ?? []).filter((r) => r.type === 'table_row');
        if (!rows.length) break;
        if (value.has_row_header === true) {
          ctx.warn('A table’s row headers became ordinary cells (only column headers are kept)');
        }
        out.push({
          type: 'table',
          content: rows.map((row, n) => ({
            type: 'tableRow',
            content: (
              ((row.table_row as { cells?: NotionRichText[][] } | undefined)?.cells ??
                []) as NotionRichText[][]
            ).map((cell) => ({
              type: header && n === 0 ? 'tableHeader' : 'tableCell',
              content: [paragraph(richText(cell, ctx))],
            })),
          })),
        });
        break;
      }
      case 'column_list': {
        const columns: JSONContent[] = [];
        for (const col of block.children ?? []) {
          const inner = await blocks(col.children ?? [], ctx);
          columns.push({ type: 'column', content: inner.length ? inner : [paragraph([])] });
        }
        if (columns.length > 1) out.push({ type: 'columnList', content: columns });
        else out.push(...(columns[0]?.content ?? []));
        break;
      }
      case 'column':
        out.push(...(await kids()));
        break;
      case 'child_page': {
        const id = ctx.idOf(notionId(block.id));
        if (id) out.push({ type: 'pageLink', attrs: { pageId: id } });
        else {
          ctx.warn(
            `Sub-pages that aren’t shared with the integration were left out (“${String(value.title ?? 'Untitled')}”)`,
            'access',
          );
        }
        break;
      }
      case 'child_database': {
        const node = ctx.database(notionId(block.id));
        if (node) out.push(node);
        else {
          ctx.warn(
            `A database on “${ctx.where}” (“${String(value.title ?? '')}”) isn't shared with the integration, so it was left out`,
            'access',
          );
        }
        break;
      }
      case 'link_to_page': {
        const target = (value.page_id ?? value.database_id) as string | undefined;
        const id = target ? ctx.idOf(notionId(target)) : null;
        if (id) out.push({ type: 'pageLink', attrs: { pageId: id } });
        else if (target) ctx.warn('Links to pages that weren’t imported were left out', 'link');
        break;
      }
      case 'breadcrumb':
        out.push({ type: 'breadcrumb' });
        break;
      case 'table_of_contents':
        out.push({ type: 'tableOfContents' });
        break;
      case 'image':
      case 'video':
      case 'audio':
      case 'pdf':
      case 'file': {
        const src = fileOf(value);
        if (!src) break;
        const caption = plainText(value.caption as NotionRichText[] | undefined);
        const name =
          typeof value.name === 'string' && value.name ? value.name : nameFromUrl(src.url);
        if (type === 'video' && !src.hosted && VIDEO_SITES.test(src.url)) {
          out.push({ type: 'embed', attrs: { url: src.url } });
          break;
        }
        const fileId = await ctx.file(src.url, name, src.hosted);
        if (fileId) {
          out.push({
            type,
            attrs: { fileId, name, ...(caption && type !== 'file' ? { caption } : {}) },
          });
        } else if (!src.hosted) {
          out.push({ type, attrs: { src: src.url, name, ...(caption ? { caption } : {}) } });
        } else {
          ctx.warn(`A file on “${ctx.where}” couldn't be downloaded from Notion: ${name}`, 'file');
        }
        if (caption && type === 'file' && fileId) ctx.warn('Captions of files weren’t kept');
        break;
      }
      case 'bookmark':
      case 'link_preview': {
        const url = String(value.url ?? '');
        if (/^https?:\/\//.test(url)) out.push({ type: 'bookmark', attrs: { url, title: '' } });
        if (plainText(value.caption as NotionRichText[] | undefined)) {
          ctx.warn('Captions of bookmarks weren’t kept');
        }
        break;
      }
      case 'embed': {
        const url = String(value.url ?? '');
        if (/^https?:\/\//.test(url)) out.push({ type: 'embed', attrs: { url } });
        if (plainText(value.caption as NotionRichText[] | undefined)) {
          ctx.warn('Captions of embeds weren’t kept');
        }
        break;
      }
      case 'synced_block': {
        // One shared block for the original and its copies (a copy's children are the
        // original's); without somewhere to keep it, the content in place.
        const from = (value as { synced_from?: { block_id?: string } | null }).synced_from;
        const original = notionId(from?.block_id ?? block.id);
        const inner = await kids();
        const syncedId = ctx.synced?.(original, inner) ?? null;
        if (syncedId) out.push({ type: 'syncedBlock', attrs: { syncedId } });
        else out.push(...inner);
        break;
      }
      case 'template': {
        // Notion's old template button: its label, and what it would add, in a toggle.
        const inner = await kids();
        out.push({
          type: 'details',
          content: [
            { type: 'detailsSummary', content: textOnly(rich()) },
            { type: 'detailsContent', content: inner.length ? inner : [paragraph([])] },
          ],
        });
        ctx.warn(
          `A template button on “${ctx.where}” came across as a toggle of its blocks`,
          'template',
        );
        break;
      }
      case 'tab':
        out.push(...(await kids()));
        ctx.warn('Tabs were laid out one after another');
        break;
      default: {
        const kind =
          type === 'unsupported'
            ? String((value as { block_type?: string }).block_type ?? 'unsupported')
            : type;
        const what =
          kind === 'button' ? 'A Notion button' : `A Notion “${kind.replace(/_/g, ' ')}” block`;
        out.push({
          type: 'callout',
          attrs: { icon: '🧩', color: 'gray_background' },
          content: [
            paragraph([
              {
                type: 'text',
                text:
                  kind === 'button'
                    ? `${what} was here. Notion doesn't share what buttons do, so make it again with / Button.`
                    : `${what} was here. Notion doesn't share it through its API.`,
              },
            ]),
          ],
        });
        ctx.warn(
          kind === 'button'
            ? `“${ctx.where}” had buttons: Notion doesn't share what they do, so they need making again (a note marks each)`
            : `“${ctx.where}” had a ${kind.replace(/_/g, ' ')} block Notion doesn't share (a note marks it)`,
          kind === 'button' ? 'template' : 'block',
        );
        out.push(...(await kids()));
      }
    }
  }
  return out;
}
