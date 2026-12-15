/**
 * Unzipping within limits, with small zips made here and the limits lowered to fit them: total
 * and per-entry size, entry count, zips in zips, the compression ratio guard, sizes that lie,
 * and names that would leave the archive's folder.
 */
import { strToU8, zipSync, type Zippable } from 'fflate';
import { describe, expect, it } from 'vitest';
import {
  ArchiveLimitError,
  IMPORT_LIMITS,
  newBudget,
  unpackArchive,
  unzipLimited,
  type ArchiveLimits,
} from './zip';

const limits = (patch: Partial<ArchiveLimits>): ArchiveLimits => ({ ...IMPORT_LIMITS, ...patch });
const bytes = (n: number, fill = 0x61) => new Uint8Array(n).fill(fill);
/** Random bytes: they don't compress, so packed and unpacked sizes are about the same. */
const noise = (n: number) => Uint8Array.from({ length: n }, () => Math.floor(Math.random() * 256));

/** Set every entry's declared uncompressed size (local header and central directory). */
function declare(zip: Uint8Array, size: number): Uint8Array {
  const view = new DataView(zip.buffer, zip.byteOffset, zip.byteLength);
  for (let i = 0; i + 4 <= zip.length; i++) {
    const signature = view.getUint32(i, true);
    if (signature === 0x04034b50) view.setUint32(i + 22, size, true);
    if (signature === 0x02014b50) view.setUint32(i + 24, size, true);
  }
  return zip;
}

describe('unzipLimited', () => {
  it('unpacks within the limits (deflated and stored), reading backslashes as folders', () => {
    const zip = zipSync({
      'a.txt': strToU8('hello'),
      'dir\\b.txt': [strToU8('stored'), { level: 0 }],
      'empty.txt': new Uint8Array(0),
    } as Zippable);
    const files = unzipLimited(zip);
    expect([...files.keys()]).toEqual(['a.txt', 'dir/b.txt', 'empty.txt']);
    expect(new TextDecoder().decode(files.get('dir/b.txt'))).toBe('stored');
    expect(files.get('empty.txt')).toEqual(new Uint8Array(0));
  });

  it('refuses more than the total size, counting every entry', () => {
    const zip = zipSync({ 'a.bin': noise(600), 'b.bin': noise(600) }, { level: 0 });
    expect(() => unzipLimited(zip, { limits: limits({ totalBytes: 1000 }) })).toThrow(
      /unpacks to more than 1000 bytes/,
    );
    expect(unzipLimited(zip, { limits: limits({ totalBytes: 1200 }) }).size).toBe(2);
  });

  it('refuses an entry over the per-entry size', () => {
    const zip = zipSync({ 'small.bin': noise(100), 'big.bin': noise(2048) });
    expect(() => unzipLimited(zip, { limits: limits({ entryBytes: 1024 }) })).toThrow(
      /“big\.bin” in the archive unpacks to more than 1 KB/,
    );
  });

  it('refuses more entries than the limit, before reading any', () => {
    const many: Zippable = {};
    for (let i = 0; i < 11; i++) many[`f${i}.txt`] = strToU8(String(i));
    const zip = zipSync(many);
    expect(() => unzipLimited(zip, { limits: limits({ entries: 10 }) })).toThrow(
      /more than 10 files/,
    );
    // The count is shared with what was unpacked before (the archive a zip came from).
    const budget = newBudget();
    unzipLimited(zipSync({ 'x.txt': strToU8('x') }), { budget });
    expect(budget.entries).toBe(1);
    expect(() => unzipLimited(zip, { limits: limits({ entries: 11 }), budget })).toThrow(
      ArchiveLimitError,
    );
  });

  it('refuses an entry that unpacks to over the ratio once past its threshold', () => {
    const zip = zipSync({ 'zeros.bin': bytes(64 * 1024, 0) }, { level: 9 });
    const guard = limits({ ratio: 50, ratioAfterBytes: 16 * 1024 });
    expect(() => unzipLimited(zip, { limits: guard })).toThrow(/over 50 times its packed size/);
    // Below the threshold, or with a ratio it stays under, it's fine.
    expect(() =>
      unzipLimited(zip, { limits: { ...guard, ratioAfterBytes: 1024 * 1024 } }),
    ).not.toThrow();
    expect(() => unzipLimited(zip, { limits: { ...guard, ratio: 5000 } })).not.toThrow();
  });

  it('stops inflating at the declared size when an entry lies about it', () => {
    // Says 100 bytes, inflates to 50 KB: stopped at 100, not inflated and then measured.
    const zip = declare(zipSync({ 'liar.bin': bytes(50 * 1024) }), 100);
    expect(() => unzipLimited(zip)).toThrow(/damaged/);
  });

  it('refuses a declared size over a limit before inflating anything', () => {
    const zip = declare(zipSync({ 'huge.bin': strToU8('tiny') }, { level: 0 }), 0xfffffff0);
    expect(() => unzipLimited(zip)).toThrow(/unpacks to more than 500 MB/);
  });

  it('refuses names that would leave the archive’s folder', () => {
    for (const name of [
      '../evil.txt',
      'a/../../evil.txt',
      '/etc/passwd',
      'C:/evil.txt',
      'a\\..\\..\\evil.txt',
    ]) {
      const zip = zipSync({ [name]: strToU8('x') });
      expect(() => unzipLimited(zip), name).toThrow(/outside its own folder/);
    }
  });

  it('only unpacks what the filter picks', () => {
    const zip = zipSync({ 'word/document.xml': strToU8('<w/>'), 'other.bin': noise(5000) });
    const budget = newBudget();
    const files = unzipLimited(zip, { budget, filter: (name) => name.startsWith('word/') });
    expect([...files.keys()]).toEqual(['word/document.xml']);
    expect(budget).toEqual({ bytes: 4, entries: 2 });
  });

  it("refuses something that isn't a zip", () => {
    expect(() => unzipLimited(strToU8('not a zip at all, just some text'))).toThrow(/damaged/);
  });
});

describe('unpackArchive', () => {
  it('unpacks zips in zips up to the depth limit; deeper ones stay files', () => {
    const level3 = zipSync({ 'deepest.txt': strToU8('3') });
    const level2 = zipSync({ 'c.txt': strToU8('2'), 'level3.zip': level3 });
    const level1 = zipSync({ 'b.txt': strToU8('1'), 'level2.zip': level2 });
    const top = zipSync({ 'a.txt': strToU8('0'), 'Part-1.zip': level1 });
    const paths = (depth: number) =>
      unpackArchive(top, limits({ depth }))
        .map((f) => f.path)
        .sort();
    expect(paths(2)).toEqual(['a.txt', 'b.txt', 'c.txt', 'level3.zip']);
    expect(paths(0)).toEqual(['Part-1.zip', 'a.txt']);
  });

  it('counts the zips inside against one budget (and lets an unpacked zip go)', () => {
    const inner = zipSync({ 'a.bin': noise(600), 'b.bin': noise(600) }, { level: 0 });
    const top = zipSync({ 'Part-1.zip': inner }, { level: 0 });
    // The inner zip (~1.4 KB) and its files (1.2 KB) are both held while it's unpacked.
    expect(() => unpackArchive(top, limits({ totalBytes: 2000 }))).toThrow(ArchiveLimitError);
    const budget = newBudget();
    expect(unpackArchive(top, limits({ totalBytes: 3000 }), budget)).toHaveLength(2);
    expect(budget.bytes).toBe(1200);
    expect(budget.entries).toBe(3);
  });
});
