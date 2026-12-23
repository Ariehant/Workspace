import type { Readable } from 'node:stream';

export interface ByteRange {
  start: number;
  /** Inclusive. */
  end: number;
}

/** Where attachment bytes live. Keys are `<workspace id>/<file id>`. */
export interface FileStorage {
  has(key: string): Promise<boolean>;
  put(key: string, bytes: Uint8Array, mime: string): Promise<void>;
  /** Store a file from a local path (uploads are streamed to a temp file first). */
  putFile(key: string, path: string, size: number, mime: string): Promise<void>;
  /**
   * The file's bytes as a stream (all of them, or bytes `start`–`end` inclusive), or null
   * if it isn't stored. `size` is the whole file's.
   */
  get(key: string, range?: ByteRange): Promise<{ body: Readable; size: number } | null>;
  delete(key: string): Promise<void>;
  /** Fails if the storage can't be reached (readiness checks). */
  check(): Promise<void>;
}

/** File ids: a sha256 and an optional extension (as made by the desktop's file store). */
export const FILE_ID = /^[0-9a-f]{64}(\.[a-z0-9]{1,10})?$/;
/** Sealed attachments of encrypted teamspaces: `e2e-` and a keyed hash (unchecked here). */
export const E2E_FILE_ID = /^e2e-[0-9a-f]{64}$/;
/** Either kind (what the file routes take). */
export const STORED_FILE_ID = /^(?:[0-9a-f]{64}(?:\.[a-z0-9]{1,10})?|e2e-[0-9a-f]{64})$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export function fileKey(workspaceId: string, fileId: string): string {
  if (!UUID.test(workspaceId) || !STORED_FILE_ID.test(fileId)) throw new Error('Invalid file key');
  return `${workspaceId}/${fileId}`;
}
