/**
 * Unzipping what someone chose to import, within limits: an archive is untrusted, and a small
 * one can unpack to far more than memory (a zip bomb), hold millions of entries, nest zips in
 * zips, or name files outside its folder. Each limit is checked against the sizes the zip
 * declares before anything is inflated, and again while inflating (a declared size can lie),
 * so an archive is refused before it costs more than a limit, not after.
 *
 * Nothing is written to disk by an entry's name (attachments are stored by content hash), but
 * names that would leave the archive's folder (`..`, absolute, a drive letter) are refused all
 * the same, and backslashes are read as folder separators.
 */
import { Inflate, strFromU8 } from 'fflate';
import type { ArchiveFile } from './paths';

export interface ArchiveLimits {
  /** Bytes all entries together may unpack to (zips inside zips included). */
  totalBytes: number;
  /** Bytes one entry may unpack to. */
  entryBytes: number;
  /** Entries (files and folders), all archives together. */
  entries: number;
  /** How deep zips inside zips are unpacked (deeper ones are imported as files). */
  depth: number;
  /** An entry past `ratioAfterBytes` may unpack to at most this many times its packed size. */
  ratio: number;
  ratioAfterBytes: number;
  /** How long a desktop import may run before it's stopped (the import worker's budget). */
  timeMs: number;
}

const MB = 1024 * 1024;

/** The limits for imports: the one place they're set. */
export const IMPORT_LIMITS: ArchiveLimits = {
  totalBytes: 2048 * MB,
  entryBytes: 500 * MB,
  entries: 50_000,
  depth: 2,
  ratio: 200,
  ratioAfterBytes: 10 * MB,
  timeMs: 10 * 60_000,
};

/** The message a desktop import that ran out of time shows. */
export const IMPORT_TOO_LONG = 'This import took too long and was stopped.';

/** An archive over one of the limits (the message says which, for the person). */
export class ArchiveLimitError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ArchiveLimitError';
  }
}

/** What's been unpacked so far, shared by an archive and the zips inside it. */
export interface ArchiveBudget {
  bytes: number;
  entries: number;
}

export const newBudget = (): ArchiveBudget => ({ bytes: 0, entries: 0 });

export function formatBytes(bytes: number): string {
  for (const [unit, size] of [
    ['GB', 1024 * MB],
    ['MB', MB],
    ['KB', 1024],
  ] as const)
    if (bytes >= size) return `${Math.round((bytes / size) * 10) / 10} ${unit}`;
  return `${bytes} bytes`;
}

const damaged = () => new Error("The archive is damaged, or isn't a zip file.");

interface Entry {
  name: string;
  flags: number;
  method: number;
  packed: number;
  size: number;
  local: number;
}

/** The entry's name as a path inside the archive, or an error if it would leave it. */
function safeName(raw: string): string {
  const name = raw.replace(/\\/g, '/');
  if (
    name.startsWith('/') ||
    /^[a-z]:/i.test(name) ||
    name.includes('\0') ||
    name.split('/').includes('..')
  )
    throw new ArchiveLimitError(
      `The archive has a file outside its own folder (“${raw.slice(0, 100)}”), so it wasn't imported.`,
    );
  return name;
}

/** The central directory's entries (checked against the entry limit before they're read). */
function directory(data: Uint8Array, limits: ArchiveLimits, budget: ArchiveBudget): Entry[] {
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const u16 = (at: number) => view.getUint16(at, true);
  const u32 = (at: number) => view.getUint32(at, true);
  const u64 = (at: number) => Number(view.getBigUint64(at, true));
  let end = data.length - 22;
  const stop = Math.max(0, end - 0xffff);
  while (end >= stop && u32(end) !== 0x06054b50) end--;
  if (end < stop) throw damaged();
  let count = u16(end + 10);
  let offset = u32(end + 16);
  if (end >= 20 && u32(end - 20) === 0x07064b50) {
    const zip64 = u64(end - 12);
    if (zip64 + 56 <= data.length && u32(zip64) === 0x06064b50) {
      count = u64(zip64 + 32);
      offset = u64(zip64 + 48);
    }
  }
  if (budget.entries + count > limits.entries)
    throw new ArchiveLimitError(
      `The archive has more than ${limits.entries.toLocaleString('en')} files, more than an import can take.`,
    );
  budget.entries += count;
  const entries: Entry[] = [];
  for (let i = 0; i < count; i++) {
    if (offset + 46 > data.length || u32(offset) !== 0x02014b50) throw damaged();
    const nameLength = u16(offset + 28);
    const extraLength = u16(offset + 30);
    const extraStart = offset + 46 + nameLength;
    if (extraStart + extraLength > data.length) throw damaged();
    const flags = u16(offset + 8);
    let packed = u32(offset + 20);
    let size = u32(offset + 24);
    let local = u32(offset + 42);
    // Zip64: the sizes and offset that didn't fit, in this order, in extra field 1.
    if (size === 0xffffffff || packed === 0xffffffff || local === 0xffffffff) {
      for (let at = extraStart; at + 4 <= extraStart + extraLength; at += 4 + u16(at + 2)) {
        if (u16(at) !== 1) continue;
        let field = at + 4;
        const next = () => {
          if (field + 8 > at + 4 + u16(at + 2)) throw damaged();
          const value = u64(field);
          field += 8;
          return value;
        };
        if (size === 0xffffffff) size = next();
        if (packed === 0xffffffff) packed = next();
        if (local === 0xffffffff) local = next();
        break;
      }
    }
    const name = strFromU8(data.subarray(offset + 46, extraStart), !(flags & 0x800));
    entries.push({ name: safeName(name), flags, method: u16(offset + 10), packed, size, local });
    offset = extraStart + extraLength + u16(offset + 32);
  }
  return entries;
}

const CHUNK = 16 * 1024;

/**
 * One entry's bytes, inflated a chunk at a time and counted as they come: over the entry's
 * limit, the archive's, the ratio guard or its own declared size, it stops there.
 */
function inflateEntry(
  data: Uint8Array,
  entry: Entry,
  limits: ArchiveLimits,
  budget: ArchiveBudget,
): Uint8Array {
  const tooBig = (size: number) => {
    if (size > limits.entryBytes)
      throw new ArchiveLimitError(
        `“${entry.name}” in the archive unpacks to more than ${formatBytes(limits.entryBytes)}, more than an import can take.`,
      );
    if (budget.bytes + size > limits.totalBytes)
      throw new ArchiveLimitError(
        `The archive unpacks to more than ${formatBytes(limits.totalBytes)}, more than an import can take.`,
      );
    if (size > limits.ratioAfterBytes && size > limits.ratio * Math.max(entry.packed, 1))
      throw new ArchiveLimitError(
        `“${entry.name}” in the archive unpacks to over ${limits.ratio} times its packed size, as a zip bomb does, so it wasn't imported.`,
      );
  };
  if (entry.flags & 1) throw new Error(`“${entry.name}” in the archive is password-protected.`);
  tooBig(entry.size); // What it says it is, before anything is read.
  const local = entry.local;
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  if (local + 30 > data.length || view.getUint32(local, true) !== 0x04034b50) throw damaged();
  const start = local + 30 + view.getUint16(local + 26, true) + view.getUint16(local + 28, true);
  if (start + entry.packed > data.length) throw damaged();
  const packed = data.subarray(start, start + entry.packed);
  if (entry.method === 0) {
    tooBig(packed.length);
    budget.bytes += packed.length;
    return packed.slice();
  }
  if (entry.method !== 8)
    throw new Error(`“${entry.name}” in the archive is compressed in a way this app can't read.`);
  const out = new Uint8Array(entry.size);
  let size = 0;
  const inflate = new Inflate((chunk) => {
    // Inflating more than it declared: damaged, or lying about its size.
    if (size + chunk.length > out.length) throw damaged();
    tooBig(size + chunk.length);
    out.set(chunk, size);
    size += chunk.length;
  });
  if (packed.length === 0) throw damaged();
  for (let at = 0; at < packed.length; at += CHUNK)
    inflate.push(packed.subarray(at, at + CHUNK), at + CHUNK >= packed.length);
  budget.bytes += size;
  return size === out.length ? out : out.slice(0, size);
}

/**
 * A zip's entries by path (folders end in `/`), within `limits`, adding to `budget` (shared
 * with the archive it came from, if any). `filter` picks the entries to unpack (the others
 * count as entries, not bytes).
 */
export function unzipLimited(
  data: Uint8Array,
  options: {
    limits?: ArchiveLimits;
    budget?: ArchiveBudget;
    filter?: (name: string) => boolean;
  } = {},
): Map<string, Uint8Array> {
  const limits = options.limits ?? IMPORT_LIMITS;
  const budget = options.budget ?? newBudget();
  const files = new Map<string, Uint8Array>();
  for (const entry of directory(data, limits, budget)) {
    if (options.filter && !options.filter(entry.name)) continue;
    files.set(entry.name, inflateEntry(data, entry, limits, budget));
  }
  return files;
}

/**
 * An archive's files, with zips inside it (Notion's `Part-1.zip`) unpacked in place up to
 * `limits.depth` deep, all within one budget.
 */
export function unpackArchive(
  data: Uint8Array,
  limits: ArchiveLimits = IMPORT_LIMITS,
  budget: ArchiveBudget = newBudget(),
  depth = 0,
): ArchiveFile[] {
  const out: ArchiveFile[] = [];
  for (const [path, bytes] of unzipLimited(data, { limits, budget })) {
    if (path.endsWith('/')) continue;
    if (/\.zip$/i.test(path) && depth < limits.depth) {
      out.push(...unpackArchive(bytes, limits, budget, depth + 1));
      budget.bytes -= bytes.length; // The inner zip itself is let go once it's unpacked.
    } else out.push({ path, data: bytes });
  }
  return out;
}
