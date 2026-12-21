/**
 * The text of an Office file (Word, Excel, PowerPoint), read from its zipped XML: enough
 * for a preview or an AI's context, not a faithful copy.
 */
import { unzipSync } from 'fflate';

const decode = (xml: string) =>
  xml
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_m, n: string) => String.fromCodePoint(Number(n)))
    .replace(/&amp;/g, '&');

/** The runs of text in some Office XML, a line per paragraph. */
function paragraphs(xml: string, run: string, paragraph: string): string {
  const lines: string[] = [];
  for (const p of xml.split(new RegExp(`</${paragraph}>`))) {
    const parts = [...p.matchAll(new RegExp(`<${run}(?:\\s[^>]*)?>([^<]*)</${run}>`, 'g'))];
    const line = decode(parts.map((m) => m[1]).join('')).trim();
    if (line) lines.push(line);
  }
  return lines.join('\n');
}

const byNumber = (prefix: string) => (a: string, b: string) =>
  Number(a.slice(prefix.length).replace(/\D/g, '')) -
  Number(b.slice(prefix.length).replace(/\D/g, ''));

function unzip(bytes: Uint8Array, want: (name: string) => boolean) {
  const files = unzipSync(bytes, { filter: (f) => want(f.name) });
  const text: Record<string, string> = {};
  for (const [name, data] of Object.entries(files)) text[name] = new TextDecoder().decode(data);
  return text;
}

function word(bytes: Uint8Array): string {
  const files = unzip(bytes, (n) => n === 'word/document.xml');
  return paragraphs(files['word/document.xml'] ?? '', 'w:t', 'w:p');
}

function powerpoint(bytes: Uint8Array): string {
  const prefix = 'ppt/slides/slide';
  const files = unzip(bytes, (n) => n.startsWith(prefix) && n.endsWith('.xml'));
  return Object.keys(files)
    .sort(byNumber(prefix))
    .map((name, i) => `## Slide ${i + 1}\n${paragraphs(files[name]!, 'a:t', 'a:p')}`)
    .join('\n\n');
}

/** A cell reference's column ("C7" → 2). */
const column = (ref: string) =>
  [...(ref.match(/^[A-Z]+/)?.[0] ?? 'A')].reduce((n, c) => n * 26 + c.charCodeAt(0) - 64, 0) - 1;

function excel(bytes: Uint8Array, maxRows = 200): string {
  const prefix = 'xl/worksheets/sheet';
  const files = unzip(
    bytes,
    (n) =>
      n === 'xl/sharedStrings.xml' ||
      n === 'xl/workbook.xml' ||
      (n.startsWith(prefix) && n.endsWith('.xml')),
  );
  const shared = (files['xl/sharedStrings.xml'] ?? '')
    .split('</si>')
    .slice(0, -1)
    .map((si) =>
      decode([...si.matchAll(/<t(?:\s[^>]*)?>([^<]*)<\/t>/g)].map((m) => m[1]).join('')),
    );
  const names = [
    ...(files['xl/workbook.xml'] ?? '').matchAll(/<sheet\b[^>]*\bname="([^"]*)"/g),
  ].map((m) => decode(m[1]!));
  return Object.keys(files)
    .filter((n) => n.startsWith(prefix))
    .sort(byNumber(prefix))
    .map((name, i) => {
      const rows = [...files[name]!.matchAll(/<row\b[^>]*>([\s\S]*?)<\/row>/g)].slice(0, maxRows);
      const lines = rows.map((row) => {
        const cells: string[] = [];
        for (const c of row[1]!.matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
          const attrs = c[1] ?? '';
          const ref = /\br="([A-Z]+\d+)"/.exec(attrs)?.[1] ?? 'A1';
          const type = /\bt="(\w+)"/.exec(attrs)?.[1];
          const inner = c[2] ?? '';
          const v = /<v>([^<]*)<\/v>/.exec(inner)?.[1];
          const value =
            type === 's'
              ? (shared[Number(v)] ?? '')
              : type === 'inlineStr'
                ? decode(/<t(?:\s[^>]*)?>([^<]*)<\/t>/.exec(inner)?.[1] ?? '')
                : decode(v ?? '');
          cells[column(ref)] = value;
        }
        return `| ${Array.from(cells, (x) => (x ?? '').replace(/\|/g, '\\|')).join(' | ')} |`;
      });
      return `## ${names[i] ?? `Sheet ${i + 1}`}\n${lines.join('\n')}`;
    })
    .join('\n\n');
}

const EXT = /\.([a-z0-9]+)$/i;

/** Can this file's text be read here (by its name)? */
export const readableFile = (name: string) =>
  /^(docx|pptx|xlsx|txt|md|csv|json|log|yaml|yml|xml|html?)$/i.test(EXT.exec(name)?.[1] ?? '');

/** A file's text by its name's extension; null when it isn't one read here. */
export function officeText(name: string, bytes: Uint8Array): string | null {
  const ext = (EXT.exec(name)?.[1] ?? '').toLowerCase();
  try {
    if (ext === 'docx') return word(bytes);
    if (ext === 'pptx') return powerpoint(bytes);
    if (ext === 'xlsx') return excel(bytes);
  } catch {
    return null;
  }
  if (readableFile(name)) return new TextDecoder().decode(bytes);
  return null;
}

/** Text from some HTML (a OneNote page, a Teams message, a SharePoint page's parts). */
export function htmlText(html: string): string {
  return decode(
    html
      .replace(/<(script|style)\b[\s\S]*?<\/\1>/gi, '')
      .replace(/<br\s*\/?>/gi, '\n')
      .replace(/<\/(p|div|h[1-6]|li|tr|table|ul|ol)>/gi, '\n')
      .replace(/<[^>]+>/g, '')
      .replace(/&nbsp;/g, ' '),
  )
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}
