/**
 * Unpack a .tgz (an npm package's tarball) into a folder: what the built-in server's database
 * comes in. Only what such a tarball holds is understood: files, folders and symbolic links,
 * with ustar, pax and GNU long names. Nothing is written outside the folder.
 */
import { createReadStream, existsSync } from 'node:fs';
import { chmod, copyFile, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, normalize, relative, sep } from 'node:path';
import { createGunzip } from 'node:zlib';

const BLOCK = 512;

export interface TarEntry {
  /** The path inside the archive, `/`-separated. */
  path: string;
  type: 'file' | 'dir' | 'symlink' | 'other';
  mode: number;
  linkTarget: string;
  data: Buffer;
}

const text = (block: Buffer, start: number, length: number) => {
  const field = block.subarray(start, start + length);
  const end = field.indexOf(0);
  return field.subarray(0, end === -1 ? field.length : end).toString('utf8');
};

const octal = (block: Buffer, start: number, length: number) => {
  const field = text(block, start, length).trim();
  return field ? parseInt(field, 8) : 0;
};

/** The `path` and `linkpath` records of a pax header. */
function paxRecords(data: Buffer): Map<string, string> {
  const records = new Map<string, string>();
  let at = 0;
  while (at < data.length) {
    const space = data.indexOf(0x20, at);
    if (space === -1) break;
    const length = Number(data.subarray(at, space).toString('ascii'));
    if (!Number.isInteger(length) || length <= 0) break;
    const record = data.subarray(space + 1, at + length - 1).toString('utf8');
    const equals = record.indexOf('=');
    if (equals > 0) records.set(record.slice(0, equals), record.slice(equals + 1));
    at += length;
  }
  return records;
}

/** Bytes arriving in chunks, taken from the front without copying more than once. */
class Queue {
  private chunks: Buffer[] = [];
  length = 0;
  push(chunk: Buffer) {
    this.chunks.push(chunk);
    this.length += chunk.length;
  }
  take(n: number): Buffer {
    const out = Buffer.allocUnsafe(n);
    let filled = 0;
    while (filled < n) {
      const head = this.chunks[0]!;
      const used = Math.min(head.length, n - filled);
      head.copy(out, filled, 0, used);
      filled += used;
      if (used === head.length) this.chunks.shift();
      else this.chunks[0] = head.subarray(used);
    }
    this.length -= n;
    return out;
  }
  rest(): Buffer {
    return this.take(this.length);
  }
}

/** Read a tar stream's entries, one at a time. */
export async function* tarEntries(stream: AsyncIterable<Buffer>): AsyncGenerator<TarEntry> {
  const queue = new Queue();
  let pending: { header: Buffer; size: number } | null = null;
  let longName: string | null = null;
  let longLink: string | null = null;
  let pax: Map<string, string> | null = null;

  for await (const chunk of stream) {
    queue.push(chunk);
    for (;;) {
      if (!pending) {
        if (queue.length < BLOCK) break;
        const header = queue.take(BLOCK);
        // Two zero blocks end the archive; one is enough to stop reading.
        if (header.every((byte) => byte === 0)) return;
        pending = { header, size: octal(header, 124, 12) };
      }
      const padded = Math.ceil(pending.size / BLOCK) * BLOCK;
      if (queue.length < padded) break;
      const block = queue.take(padded);
      const data = block.subarray(0, pending.size);
      const { header } = pending;
      pending = null;

      const flag = String.fromCharCode(header[156] ?? 0);
      if (flag === 'L') {
        longName = text(data, 0, data.length);
        continue;
      }
      if (flag === 'K') {
        longLink = text(data, 0, data.length);
        continue;
      }
      if (flag === 'x') {
        pax = paxRecords(data);
        continue;
      }
      if (flag === 'g') continue;

      const name = text(header, 0, 100);
      const prefix = text(header, 345, 155);
      const path = pax?.get('path') ?? longName ?? (prefix ? `${prefix}/${name}` : name);
      const linkTarget = pax?.get('linkpath') ?? longLink ?? text(header, 157, 100);
      longName = longLink = pax = null;
      yield {
        path,
        type:
          flag === '0' || flag === '\0' || flag === '7'
            ? 'file'
            : flag === '5'
              ? 'dir'
              : flag === '2'
                ? 'symlink'
                : 'other',
        mode: octal(header, 100, 8),
        linkTarget,
        data,
      };
    }
  }
  if (pending || queue.rest().some((byte) => byte !== 0))
    throw new Error('The archive ends early.');
}

/** Where an archive path goes under `dest`, or null if it would land outside it. */
export function safeTarget(dest: string, path: string): string | null {
  if (!path || isAbsolute(path) || /^[A-Za-z]:/.test(path)) return null;
  const target = normalize(join(dest, path));
  const rel = relative(dest, target);
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) return null;
  return target;
}

/**
 * Unpack the entries under `from` (e.g. `package/native/`) of a .tgz into `dest`, which is
 * emptied first. A link that would point outside `dest` is skipped, as is anything else
 * a database's files never are (devices and the like).
 */
export async function extractTgz(file: string, dest: string, from = ''): Promise<number> {
  await rm(dest, { recursive: true, force: true });
  await mkdir(dest, { recursive: true });
  let count = 0;
  const gunzip = createReadStream(file).pipe(createGunzip());
  for await (const entry of tarEntries(gunzip)) {
    if (!entry.path.startsWith(from)) continue;
    const target = safeTarget(dest, entry.path.slice(from.length));
    if (!target) continue;
    if (entry.type === 'dir') {
      await mkdir(target, { recursive: true });
    } else if (entry.type === 'file') {
      await mkdir(dirname(target), { recursive: true });
      await writeFile(target, entry.data);
      // Programs keep their execute bits; Windows has none to keep.
      if (process.platform !== 'win32') await chmod(target, (entry.mode & 0o755) | 0o600);
      count++;
    } else if (entry.type === 'symlink') {
      const resolved = normalize(join(dirname(target), entry.linkTarget));
      const rel = relative(dest, resolved);
      if (isAbsolute(entry.linkTarget) || rel.startsWith('..') || rel.split(sep)[0] === '..') {
        continue;
      }
      await mkdir(dirname(target), { recursive: true });
      await symlink(entry.linkTarget, target).catch(() => {});
    }
  }
  return count;
}

/**
 * The links an embedded-postgres package lists in `pg-symlinks.json` instead of holding them
 * (npm keeps no links): `{ source, target }` paths from the package's root, under `native/`.
 * Made relative, as the package's own install script does; copied where links can't be made.
 */
export async function hydrateLinks(dest: string): Promise<number> {
  const listed: unknown = JSON.parse(
    await readFile(join(dest, 'pg-symlinks.json'), 'utf8').catch(() => '[]'),
  );
  if (!Array.isArray(listed)) return 0;
  let made = 0;
  for (const item of listed) {
    const { source, target } = (item ?? {}) as { source?: unknown; target?: unknown };
    if (typeof source !== 'string' || typeof target !== 'string') continue;
    const strip = (path: string) => path.replace(/^native\//, '');
    const from = safeTarget(dest, strip(source));
    const to = safeTarget(dest, strip(target));
    if (!from || !to || !existsSync(from) || existsSync(to)) continue;
    await mkdir(dirname(to), { recursive: true });
    try {
      await symlink(relative(dirname(to), from), to);
    } catch {
      await copyFile(from, to);
    }
    made++;
  }
  return made;
}
