/**
 * Google Drive files (Phase 8 N9): a page points at a file in someone's Drive. The block keeps
 * the file's id and what Drive said about it when it was linked (name, type, size, when it
 * changed), and opens the file in Drive. Drive itself is reached through the server's Google
 * Drive integration (docs/integrations.md); the desktop no longer signs in to Google itself.
 */

/** A pointer to a Drive file, as a block keeps it. */
export interface DriveFileRef {
  fileId: string;
  name: string;
  mimeType: string;
  /** When it last changed and its size (Google Docs have none), as Drive last said. */
  modifiedAt: number | null;
  size: number | null;
}

/** Drive file ids: letters, digits, `-` and `_`. */
const DRIVE_ID = /^[\w-]{10,200}$/;

export const isDriveFileId = (id: unknown): id is string =>
  typeof id === 'string' && DRIVE_ID.test(id);

/** Where a Drive file opens in the browser (built from its id, never from a page's URL). */
export function driveOpenUrl(fileId: string): string {
  return `https://drive.google.com/open?id=${encodeURIComponent(fileId)}`;
}

const KINDS: Record<string, string> = {
  'application/vnd.google-apps.document': 'Google Docs',
  'application/vnd.google-apps.spreadsheet': 'Google Sheets',
  'application/vnd.google-apps.presentation': 'Google Slides',
  'application/vnd.google-apps.form': 'Google Forms',
  'application/vnd.google-apps.drawing': 'Google Drawings',
  'application/vnd.google-apps.folder': 'Folder',
  'application/pdf': 'PDF',
};

/** What kind of file, for people: "Google Sheets", "PDF", "Image", "File". */
export function driveKind(mimeType: string): string {
  const kind = KINDS[mimeType];
  if (kind) return kind;
  if (mimeType.startsWith('image/')) return 'Image';
  if (mimeType.startsWith('video/')) return 'Video';
  if (mimeType.startsWith('audio/')) return 'Audio';
  return 'File';
}

/** A pointer as a block's attributes hold it, or null when they don't make one. */
export function driveFileOf(attrs: Record<string, unknown> | undefined): DriveFileRef | null {
  if (!attrs || !isDriveFileId(attrs.fileId)) return null;
  const number = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
  return {
    fileId: attrs.fileId,
    name: typeof attrs.name === 'string' && attrs.name ? attrs.name : 'Untitled',
    mimeType: typeof attrs.mimeType === 'string' ? attrs.mimeType : '',
    modifiedAt: number(attrs.modifiedAt),
    size: number(attrs.size),
  };
}
