/**
 * Where an import comes from, for the one Import dialog: each app, how to export from it, and
 * the files it makes (the file picker's filter). Whatever is picked, the importer reads each
 * file by what it is, so a source only guides people; "Other files" takes anything we read.
 * Notion also connects through its API (the desktop), without an export.
 */
export type ImportSourceKey =
  'notion' | 'word' | 'evernote' | 'trello' | 'asana' | 'jira' | 'monday' | 'confluence' | 'files';

export interface ImportSource {
  key: ImportSourceKey;
  name: string;
  /** What to bring, in a few words. */
  detail: string;
  /** How to export it there. */
  howTo: string;
  /** The file picker's filter. */
  filter: { name: string; extensions: string[] };
}

/** Every file kind an import reads. */
export const IMPORT_EXTENSIONS = [
  'docx',
  'zip',
  'enex',
  'json',
  'md',
  'markdown',
  'html',
  'htm',
  'csv',
  'xlsx',
  'txt',
];

export const IMPORT_SOURCES: readonly ImportSource[] = [
  {
    key: 'notion',
    name: 'Notion',
    detail: 'Connect your workspace, or an export',
    howTo:
      'In Notion: Settings → Export all workspace content, as Markdown & CSV or HTML. Choose the .zip it makes.',
    filter: { name: 'Notion export (.zip)', extensions: ['zip'] },
  },
  {
    key: 'word',
    name: 'Word or Google Docs',
    detail: '.docx documents',
    howTo:
      'Save as Word Document (.docx). From Google Docs: File → Download → Microsoft Word (.docx). Older .doc files need saving as .docx first.',
    filter: { name: 'Word documents (.docx)', extensions: ['docx'] },
  },
  {
    key: 'evernote',
    name: 'Evernote',
    detail: 'Notebooks as .enex',
    howTo:
      'Select notes or a notebook → Export → ENEX, one file per notebook. Each notebook becomes a database of its notes.',
    filter: { name: 'Evernote notebooks (.enex)', extensions: ['enex'] },
  },
  {
    key: 'trello',
    name: 'Trello',
    detail: "A board's JSON",
    howTo:
      'Board menu → Print, export and share → Export as JSON. The board becomes a database grouped by list.',
    filter: { name: 'Trello board (.json)', extensions: ['json'] },
  },
  {
    key: 'asana',
    name: 'Asana',
    detail: "A project's CSV",
    howTo: "The project's menu → Export/Print → CSV.",
    filter: { name: 'Asana project (.csv)', extensions: ['csv'] },
  },
  {
    key: 'jira',
    name: 'Jira',
    detail: 'Issues as CSV',
    howTo: 'Filters → the issues to move → Export → Export CSV (all fields).',
    filter: { name: 'Jira issues (.csv)', extensions: ['csv'] },
  },
  {
    key: 'monday',
    name: 'monday.com',
    detail: "A board's Excel file",
    howTo: "The board's menu → Export board to Excel.",
    filter: { name: 'monday.com board (.xlsx)', extensions: ['xlsx'] },
  },
  {
    key: 'confluence',
    name: 'Confluence',
    detail: "A space's HTML export",
    howTo: 'Space settings → Export space → HTML. Choose the .zip it makes.',
    filter: { name: 'Confluence space (.zip)', extensions: ['zip'] },
  },
  {
    key: 'files',
    name: 'Other files',
    detail: 'Markdown, HTML, CSV or text, from any app',
    howTo:
      'Markdown, HTML, CSV and text files from any app, Notion included. A CSV becomes a database; a folder of pages comes as a .zip.',
    filter: {
      name: 'Markdown, HTML, CSV or text',
      extensions: ['md', 'markdown', 'html', 'htm', 'csv', 'txt', 'zip'],
    },
  },
];

export const importSource = (key: unknown): ImportSource | undefined =>
  IMPORT_SOURCES.find((source) => source.key === key);

/** The file picker's filters for a source: its own first, then everything an import reads. */
export function importFilters(key: unknown): { name: string; extensions: string[] }[] {
  const all = {
    name: 'Everything Workspace imports (Word, Notion, Confluence, Evernote, Trello, Asana, Jira, monday.com, Markdown, HTML, CSV, text)',
    extensions: IMPORT_EXTENSIONS,
  };
  const source = importSource(key);
  return source ? [source.filter, all] : [all];
}
