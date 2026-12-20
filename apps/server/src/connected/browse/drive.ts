/**
 * Google Drive, folder by folder: My Drive and Shared with me → folders → files. Through
 * the Drive MCP server's `search_files` (its query language: `parentId = '…'`,
 * `sharedWithMe = true`, `title contains '…'`).
 */
import { day, listOf, str, type BrowseAdapter, type BrowseEnv, type BrowseNode } from './types';

const FOLDER = 'application/vnd.google-apps.folder';
const PAGE = 50;
const quoted = (words: string) => `'${words.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`;

const KINDS: Record<string, string> = {
  'application/vnd.google-apps.document': 'Google Doc',
  'application/vnd.google-apps.spreadsheet': 'Google Sheet',
  'application/vnd.google-apps.presentation': 'Google Slides',
  'application/vnd.google-apps.form': 'Google Form',
  'application/pdf': 'PDF',
  [FOLDER]: 'Folder',
};

function node(e: Record<string, unknown>): BrowseNode | null {
  const id = str(e.id);
  const title = str(e.title) ?? str(e.name);
  if (!id || !title || !/^[\w-]{1,200}$/.test(id)) return null;
  const mime = str(e.mimeType) ?? '';
  const folder = mime === FOLDER;
  const kind = KINDS[mime] ?? 'File';
  return {
    n: folder ? 'folder' : 'file',
    d: { id },
    title,
    subtitle: [kind, day(e.modifiedTime) ?? day(e.modifiedDate)].filter(Boolean).join(' · '),
    type: folder ? 'folder' : kind === 'File' ? 'file' : kind,
    url: folder
      ? `https://drive.google.com/drive/folders/${id}`
      : (str(e.webViewLink) ?? `https://drive.google.com/open?id=${id}`),
    drillable: folder,
    taggable: true,
  };
}

async function find(env: BrowseEnv, where: string, q: string) {
  const words = q.trim();
  const query = `${where}${words ? ` and title contains ${quoted(words)}` : ''}`;
  const { json } = await env.call('search_files', { query, pageSize: PAGE });
  return listOf(json, ['files', 'results', 'items'])
    .map(node)
    .filter((n): n is BrowseNode => n !== null)
    .sort((a, b) => Number(b.drillable) - Number(a.drillable) || a.title.localeCompare(b.title));
}

export const drive: BrowseAdapter = {
  searches: ['root', 'folder', 'shared'],

  async roots(env, q) {
    if (!env.has('search_files')) return [];
    // Typed at the top: anything by that name, wherever it is.
    if (q.trim()) return find(env, 'trashed = false', q);
    return [
      {
        n: 'folder',
        d: { id: 'root' },
        title: 'My Drive',
        subtitle: 'Folder',
        type: 'folder',
        url: 'https://drive.google.com/drive/my-drive',
        drillable: true,
        taggable: true,
      },
      {
        n: 'shared',
        d: {},
        title: 'Shared with me',
        subtitle: 'Folder',
        type: 'folder',
        url: 'https://drive.google.com/drive/shared-with-me',
        drillable: true,
        taggable: false,
      },
    ];
  },

  async children(env, n, q) {
    if (n.n === 'shared') return find(env, 'sharedWithMe = true and trashed = false', q);
    if (n.n !== 'folder' || !n.d.id) return [];
    return find(env, `parentId = ${quoted(n.d.id)} and trashed = false`, q);
  },

  async read(env, n, cap) {
    if (n.n !== 'file') return null;
    for (const tool of ['read_file_content', 'download_file_content']) {
      if (!env.has(tool)) continue;
      const { text } = await env.call(tool, { fileId: n.d.id });
      if (text.trim()) return `# ${n.title}\n\n${text}`.slice(0, cap);
    }
    return null;
  },
};
