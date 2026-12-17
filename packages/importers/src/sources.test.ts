import { describe, expect, it } from 'vitest';
import { IMPORT_EXTENSIONS, IMPORT_SOURCES, importFilters, importSource } from './sources';

describe('import sources', () => {
  it('each app once, Notion first and "Other files" last', () => {
    const keys = IMPORT_SOURCES.map((s) => s.key);
    expect(new Set(keys).size).toBe(keys.length);
    expect(keys[0]).toBe('notion');
    expect(keys.at(-1)).toBe('files');
    expect(keys).not.toContain('obsidian');
  });

  it('every filter asks only for files an import reads', () => {
    for (const source of IMPORT_SOURCES) {
      expect(source.filter.extensions.length, source.key).toBeGreaterThan(0);
      for (const ext of source.filter.extensions) expect(IMPORT_EXTENSIONS).toContain(ext);
    }
  });

  it("a source's filter first, then everything; unknown sources get everything", () => {
    const [own, all] = importFilters('evernote');
    expect(own).toEqual({ name: 'Evernote notebooks (.enex)', extensions: ['enex'] });
    expect(all!.extensions).toEqual(IMPORT_EXTENSIONS);
    expect(importFilters('nope')).toHaveLength(1);
    expect(importFilters(undefined)[0]!.extensions).toEqual(IMPORT_EXTENSIONS);
    expect(importSource('word')?.name).toBe('Word or Google Docs');
  });
});
