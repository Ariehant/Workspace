/**
 * What an import couldn't bring across exactly, as a report someone can act on: each issue
 * with its kind and the page it was on (here, and in the app it came from), grouped by kind.
 * Kept as a page under the import, and as Markdown to download. Pure, and small: the app
 * imports it on its own (`@workspace/importers/report`).
 */
import type { JSONContent } from '@workspace/editor';

export type ImportIssueKind =
  | 'access'
  | 'link'
  | 'block'
  | 'property'
  | 'value'
  | 'file'
  | 'view'
  | 'template'
  | 'archived'
  | 'other';

/** One thing that didn't come across exactly (on one page, when it was on one). */
export interface ImportIssue {
  kind: ImportIssueKind;
  message: string;
  /** Our page (or row) it was on. */
  pageId?: string;
  /** That page's title. */
  title?: string;
  /** The page in the app it came from. */
  sourceUrl?: string;
  /** How many times it happened there. */
  count: number;
}

/** The kinds, in the order a report lists them, with what each means. */
export const ISSUE_KINDS: { kind: ImportIssueKind; label: string }[] = [
  { kind: 'access', label: 'Not shared, so left out' },
  { kind: 'link', label: 'Links to pages that weren’t imported' },
  { kind: 'block', label: 'Content that changed' },
  { kind: 'property', label: 'Properties that changed' },
  { kind: 'value', label: 'Values that were left out' },
  { kind: 'file', label: 'Files' },
  { kind: 'view', label: 'Views and dashboards' },
  { kind: 'template', label: 'Templates and buttons' },
  { kind: 'archived', label: 'Archived and trashed items, skipped' },
  { kind: 'other', label: 'Other' },
];

const MAX_ISSUES = 5000;

/** Issues as they're found: the same one on the same page counts up instead of repeating. */
export class IssueLog {
  private readonly byKey = new Map<string, ImportIssue>();
  private dropped = 0;

  add(
    kind: ImportIssueKind,
    message: string,
    at?: { pageId?: string; title?: string; sourceUrl?: string },
  ): void {
    const key = `${kind}\u0000${message}\u0000${at?.pageId ?? ''}`;
    const found = this.byKey.get(key);
    if (found) {
      found.count++;
      return;
    }
    // A pathological import shouldn't grow the report without end.
    if (this.byKey.size >= MAX_ISSUES) {
      this.dropped++;
      return;
    }
    this.byKey.set(key, {
      kind,
      message,
      ...(at?.pageId && { pageId: at.pageId }),
      ...(at?.title && { title: at.title }),
      ...(at?.sourceUrl && { sourceUrl: at.sourceUrl }),
      count: 1,
    });
  }

  list(): ImportIssue[] {
    const out = [...this.byKey.values()];
    if (this.dropped > 0) {
      out.push({
        kind: 'other',
        message: `${this.dropped} more issues weren’t listed (the report keeps ${MAX_ISSUES})`,
        count: 1,
      });
    }
    return out;
  }
}

export interface IssueGroup {
  kind: ImportIssueKind;
  label: string;
  /** Each message, with the pages it was on (none: it wasn't about one page). */
  items: { message: string; count: number; pages: ImportIssue[] }[];
}

/** Issues by kind (in `ISSUE_KINDS` order), then by message, with every page listed. */
export function groupIssues(issues: readonly ImportIssue[]): IssueGroup[] {
  const groups: IssueGroup[] = [];
  for (const { kind, label } of ISSUE_KINDS) {
    const items = new Map<string, IssueGroup['items'][number]>();
    for (const issue of issues) {
      if (issue.kind !== kind) continue;
      let item = items.get(issue.message);
      if (!item) {
        item = { message: issue.message, count: 0, pages: [] };
        items.set(issue.message, item);
      }
      item.count += issue.count;
      if (issue.pageId || issue.title) item.pages.push(issue);
    }
    if (items.size > 0) groups.push({ kind, label, items: [...items.values()] });
  }
  return groups;
}

export interface ReportSummary {
  source: string;
  pages: number;
  databases: number;
  rows: number;
  files: number;
  issues: readonly ImportIssue[];
  /** When it ran (milliseconds). */
  at?: number;
}

const times = (n: number) => (n > 1 ? ` (×${n})` : '');
const escapeMd = (s: string) => s.replace(/([\\`*_[\]<>|])/g, '\\$1');

/** The report as Markdown (to download, or paste into an issue). */
export function reportMarkdown(summary: ReportSummary): string {
  const lines: string[] = [`# ${summary.source} import report`, ''];
  if (summary.at) lines.push(`Imported ${new Date(summary.at).toISOString().slice(0, 16)}Z.`, '');
  lines.push(
    `Brought across: ${summary.pages} pages, ${summary.databases} databases, ${summary.rows} rows, ${summary.files} files.`,
    '',
  );
  const groups = groupIssues(summary.issues);
  if (groups.length === 0) {
    lines.push('Everything came across.');
    return `${lines.join('\n')}\n`;
  }
  for (const group of groups) {
    lines.push(`## ${group.label}`, '');
    for (const item of group.items) {
      lines.push(`- ${escapeMd(item.message)}${times(item.count)}`);
      for (const page of item.pages) {
        const title = escapeMd(page.title || 'Untitled');
        const link = page.sourceUrl ? ` ([open in ${summary.source}](${page.sourceUrl}))` : '';
        lines.push(`  - ${title}${times(page.count)}${link}`);
      }
    }
    lines.push('');
  }
  return `${lines.join('\n')}\n`;
}

const text = (t: string, marks?: JSONContent['marks']): JSONContent => ({
  type: 'text',
  text: t,
  ...(marks && { marks }),
});
const para = (content: JSONContent[]): JSONContent => ({ type: 'paragraph', content });

/** The report as page content: a heading per kind, each issue with links to its pages. */
export function reportContent(summary: ReportSummary): JSONContent[] {
  const out: JSONContent[] = [
    para([
      text(
        `Brought across: ${summary.pages} pages, ${summary.databases} databases, ${summary.rows} rows, ${summary.files} files.`,
      ),
    ]),
  ];
  const groups = groupIssues(summary.issues);
  if (groups.length === 0) {
    out.push(para([text('Everything came across.')]));
    return out;
  }
  out.push(
    para([
      text(
        'What didn’t come across exactly, by kind. Each line links to the page here and, where it can, to the original.',
      ),
    ]),
  );
  for (const group of groups) {
    out.push({ type: 'heading', attrs: { level: 2 }, content: [text(group.label)] });
    out.push({
      type: 'bulletList',
      content: group.items.map((item) => {
        const pages: JSONContent[] = item.pages.map((page) => {
          const line: JSONContent[] = [];
          if (page.pageId)
            line.push({ type: 'mention', attrs: { kind: 'page', pageId: page.pageId } });
          else line.push(text(page.title || 'Untitled'));
          if (page.count > 1) line.push(text(times(page.count)));
          if (page.sourceUrl) {
            line.push(
              text(' · '),
              text(`open in ${summary.source}`, [
                { type: 'link', attrs: { href: page.sourceUrl } },
              ]),
            );
          }
          return { type: 'listItem', content: [para(line)] };
        });
        return {
          type: 'listItem',
          content: [
            para([text(`${item.message}${times(item.count)}`)]),
            ...(pages.length ? [{ type: 'bulletList', content: pages }] : []),
          ],
        };
      }),
    });
  }
  return out;
}
