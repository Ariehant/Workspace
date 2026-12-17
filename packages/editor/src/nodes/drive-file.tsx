import { NodeViewWrapper, type ReactNodeViewProps } from '@tiptap/react';
import { driveFileOf, driveKind, driveOpenUrl, type DriveFileRef } from '@workspace/core';
import { cn } from '@workspace/ui';
import { File, FileImage, FileSpreadsheet, FileText, Folder, Presentation } from 'lucide-react';
import { atomBlock, dataAttr } from './atom';
import { formatBytes } from './media';

/**
 * A Google Drive file (Phase 8 N9): a link to a file in Drive, with what Drive said about it
 * when it was linked (name, kind, size, date), so it shows offline and everywhere. It opens in
 * Drive. Drive itself is reached through the server's Google Drive integration (link previews,
 * `/` From an integration); the desktop no longer signs in to Google on its own.
 */
export const DRIVE_FILE = 'driveFile';

export function driveFileNode(ref: DriveFileRef) {
  return {
    type: DRIVE_FILE,
    attrs: {
      fileId: ref.fileId,
      name: ref.name,
      mimeType: ref.mimeType,
      modifiedAt: ref.modifiedAt,
      size: ref.size,
    },
  };
}

function DriveIcon({ mimeType }: { mimeType: string }) {
  const props = { size: 18, className: 'shrink-0 text-muted' };
  if (mimeType === 'application/vnd.google-apps.folder') return <Folder {...props} />;
  if (mimeType === 'application/vnd.google-apps.spreadsheet') return <FileSpreadsheet {...props} />;
  if (mimeType === 'application/vnd.google-apps.presentation') return <Presentation {...props} />;
  if (mimeType.startsWith('image/')) return <FileImage {...props} />;
  if (mimeType === 'application/vnd.google-apps.document' || mimeType === 'application/pdf')
    return <FileText {...props} />;
  return <File {...props} />;
}

function DriveFileView({ node, selected }: ReactNodeViewProps) {
  const ref = driveFileOf(node.attrs);
  if (!ref) {
    return (
      <NodeViewWrapper>
        <div className="ws-linked-file text-sm text-muted" contentEditable={false}>
          <File size={18} className="shrink-0" /> An empty Google Drive link
        </div>
      </NodeViewWrapper>
    );
  }
  const details = [
    'Google Drive',
    driveKind(ref.mimeType),
    ref.size !== null ? formatBytes(ref.size) : null,
    ref.modifiedAt !== null
      ? new Date(ref.modifiedAt).toLocaleString(undefined, {
          dateStyle: 'medium',
          timeStyle: 'short',
        })
      : null,
  ].filter(Boolean);

  return (
    <NodeViewWrapper>
      <div
        className={cn('ws-linked-file', selected && 'is-selected')}
        contentEditable={false}
        data-testid="drive-file"
      >
        <a
          href={driveOpenUrl(ref.fileId)}
          target="_blank"
          rel="noopener noreferrer"
          draggable={false}
          className="flex min-w-0 flex-1 items-center gap-2 rounded px-1 py-1 text-left text-fg no-underline hover:bg-hover"
          title="Open in Google Drive"
          data-testid="drive-file-open"
        >
          <DriveIcon mimeType={ref.mimeType} />
          <span className="flex min-w-0 flex-col">
            <span className="truncate" data-testid="drive-file-name">
              {ref.name}
            </span>
            <span className="truncate text-xs text-faint" data-testid="drive-file-details">
              {details.join(' · ')}
            </span>
          </span>
        </a>
      </div>
    </NodeViewWrapper>
  );
}

export const DriveFileBlock = atomBlock(DRIVE_FILE, DriveFileView, {
  fileId: dataAttr('fileId'),
  name: dataAttr('name'),
  mimeType: dataAttr('mimeType'),
  modifiedAt: dataAttr('modifiedAt'),
  size: dataAttr('size'),
  preview: { default: null },
});
