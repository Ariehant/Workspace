/**
 * The attachments a doc shows: every file id (`<sha256>.<ext>`) in its current state.
 *
 * Files are referenced from many places (blocks, covers and icons, database "files"
 * cells, comments, custom emoji), so rather than knowing each, the doc's state is read
 * as bytes and searched for content hashes. Loading a doc drops deleted content (Yjs
 * garbage-collects it), so a file taken out of a page stops counting once it's indexed
 * again. Strings are stored as UTF-8, so a hash is found as written.
 */
import * as Y from 'yjs';

const HASH = /[0-9a-f]{64}/g;

/** The content hashes in `doc` (each once). */
export function fileHashesIn(doc: Y.Doc): string[] {
  const text = Buffer.from(Y.encodeStateAsUpdate(doc)).toString('latin1');
  return [...new Set(text.match(HASH) ?? [])];
}

/** A file id's content hash (the part before the extension). */
export const hashOf = (fileId: string): string => fileId.slice(0, 64);
