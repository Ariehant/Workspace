import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { access, isWithin, pathProblem } from './linked-access';

describe('pathProblem', () => {
  it('takes full paths only, and no URLs', () => {
    expect(pathProblem('/home/a/docs/plan.pdf', 'posix')).toBeNull();
    expect(pathProblem('docs/plan.pdf', 'posix')).toBe('relative');
    expect(pathProblem('file:///home/a/.ssh/id_rsa', 'posix')).toBe('url');
    expect(pathProblem('/home/a/\0x', 'posix')).toBe('invalid');
    expect(pathProblem('', 'posix')).toBe('invalid');
  });

  it('marks network paths, and refuses device and stream paths, on Windows', () => {
    expect(pathProblem('C:\\Users\\a\\plan.pdf', 'win32')).toBeNull();
    expect(pathProblem('c:/Users/a/plan.pdf', 'win32')).toBeNull();
    expect(pathProblem('\\\\evil.example\\share\\x.png', 'win32')).toBe('network');
    expect(pathProblem('//evil.example/share/x.png', 'win32')).toBe('network');
    expect(pathProblem('\\\\?\\C:\\Users\\a\\plan.pdf', 'win32')).toBe('device');
    expect(pathProblem('\\\\.\\PhysicalDrive0', 'win32')).toBe('device');
    expect(pathProblem('//?/C:/Users/a/plan.pdf', 'win32')).toBe('device');
    expect(pathProblem('\\\\nas\\share\\CON', 'win32')).toBe('device');
    expect(pathProblem('C:plan.pdf', 'win32')).toBe('relative');
    expect(pathProblem('\\Users\\a\\plan.pdf', 'win32')).toBe('relative');
    expect(pathProblem('C:\\Users\\a\\plan.pdf:secret', 'win32')).toBe('stream');
    expect(pathProblem('C:\\Users\\a\\CON', 'win32')).toBe('device');
    expect(pathProblem('C:\\Users\\a\\nul.txt', 'win32')).toBe('device');
    expect(pathProblem('C:\\Users\\a\\COM1 .png', 'win32')).toBe('device');
    expect(pathProblem('C:\\Users\\a\\console.txt', 'win32')).toBeNull();
  });
});

describe('isWithin', () => {
  it('is the folder itself or inside it', () => {
    expect(isWithin('/home/a/docs', '/home/a/docs', 'posix')).toBe(true);
    expect(isWithin('/home/a/docs', '/home/a/docs/x/plan.pdf', 'posix')).toBe(true);
    expect(isWithin('/home/a/docs/', '/home/a/docs/plan.pdf', 'posix')).toBe(true);
  });

  it('is not a folder whose name starts the same', () => {
    expect(isWithin('/home/a/docs', '/home/a/docs-evil/plan.pdf', 'posix')).toBe(false);
    expect(isWithin('/home/a/docs', '/home/a/docsplan.pdf', 'posix')).toBe(false);
  });

  it("doesn't leave with ..", () => {
    expect(isWithin('/home/a/docs', '/home/a/docs/../.ssh/id_rsa', 'posix')).toBe(false);
    expect(isWithin('/home/a/docs', '/home/a', 'posix')).toBe(false);
    expect(isWithin('/home/a/docs', '/home/a/docs/..', 'posix')).toBe(false);
    // A name that starts with dots is still inside.
    expect(isWithin('/home/a/docs', '/home/a/docs/..notes', 'posix')).toBe(true);
  });

  it('is case-sensitive on Linux', () => {
    expect(isWithin('/home/a/Docs', '/home/a/docs/plan.pdf', 'posix')).toBe(false);
  });

  it('ignores case and slashes on Windows, but not the drive', () => {
    expect(isWithin('C:\\Users\\A\\Docs', 'c:/users/a/docs/plan.pdf', 'win32')).toBe(true);
    expect(isWithin('C:\\Users\\A\\Docs', 'C:\\Users\\A\\Docs-evil\\plan.pdf', 'win32')).toBe(
      false,
    );
    expect(isWithin('C:\\Users\\A\\Docs', 'D:\\Users\\A\\Docs\\plan.pdf', 'win32')).toBe(false);
    expect(isWithin('C:\\Users\\A\\Docs', 'C:\\Users\\A\\Docs\\..\\x', 'win32')).toBe(false);
  });
});

describe('access', () => {
  let dir: string;
  let docs: string;
  beforeEach(() => {
    // Where things really are (macOS's temp folder is behind a symlink).
    dir = realpathSync(mkdtempSync(join(tmpdir(), 'workspace-access-')));
    docs = join(dir, 'docs');
    mkdirSync(join(docs, 'arm'), { recursive: true });
    mkdirSync(join(dir, 'docs-evil'));
    mkdirSync(join(dir, 'secret'));
    writeFileSync(join(docs, 'arm', 'v3.step'), 'ISO-10303-21;');
    writeFileSync(join(dir, 'docs-evil', 'plan.pdf'), '%PDF');
    writeFileSync(join(dir, 'secret', 'id_rsa'), 'key');
    writeFileSync(join(dir, 'picked.png'), 'png');
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const posix = { style: 'posix' as const };

  it('allows a granted file, or one inside a granted folder', async () => {
    expect(await access(join(docs, 'arm', 'v3.step'), [docs], posix)).toEqual({
      path: join(docs, 'arm', 'v3.step'),
    });
    expect(await access(join(dir, 'picked.png'), [join(dir, 'picked.png')], posix)).toEqual({
      path: join(dir, 'picked.png'),
    });
  });

  it('refuses a path that was never granted, without looking at it', async () => {
    const realpath = vi.fn(async (p: string) => p);
    expect(await access(join(dir, 'secret', 'id_rsa'), [docs], { ...posix, realpath })).toEqual({
      problem: 'notGranted',
    });
    expect(await access(join(dir, 'secret', 'id_rsa'), [], { ...posix, realpath })).toEqual({
      problem: 'notGranted',
    });
    expect(realpath).not.toHaveBeenCalled();
  });

  it('refuses a granted file’s neighbours', async () => {
    expect(await access(join(dir, 'secret', 'id_rsa'), [join(dir, 'picked.png')], posix)).toEqual({
      problem: 'notGranted',
    });
  });

  it('refuses .. out of a granted folder', async () => {
    expect(await access(join(docs, '..', 'secret', 'id_rsa'), [docs], posix)).toEqual({
      problem: 'notGranted',
    });
    expect(await access(`${docs}/arm/../../secret/id_rsa`, [docs], posix)).toEqual({
      problem: 'notGranted',
    });
  });

  it('refuses a folder whose name only starts the same', async () => {
    expect(await access(join(dir, 'docs-evil', 'plan.pdf'), [docs], posix)).toEqual({
      problem: 'notGranted',
    });
  });

  it('refuses a symlink in a granted folder that leads out of it', async () => {
    symlinkSync(join(dir, 'secret', 'id_rsa'), join(docs, 'notes.png'));
    symlinkSync(join(dir, 'secret'), join(docs, 'more'));
    expect(await access(join(docs, 'notes.png'), [docs], posix)).toEqual({
      problem: 'notGranted',
    });
    expect(await access(join(docs, 'more', 'id_rsa'), [docs], posix)).toEqual({
      problem: 'notGranted',
    });
  });

  it('allows a symlink that stays inside, as where it leads', async () => {
    symlinkSync(join(docs, 'arm', 'v3.step'), join(docs, 'latest.step'));
    expect(await access(join(docs, 'latest.step'), [docs], posix)).toEqual({
      path: join(docs, 'arm', 'v3.step'),
    });
  });

  it('stops counting a grant that has become a symlink', async () => {
    const granted = join(dir, 'report.pdf');
    symlinkSync(join(dir, 'secret', 'id_rsa'), granted);
    expect(await access(granted, [granted], posix)).toEqual({ problem: 'notGranted' });
    const folder = join(dir, 'projects');
    symlinkSync(join(dir, 'secret'), folder);
    expect(await access(join(folder, 'id_rsa'), [folder], posix)).toEqual({
      problem: 'notGranted',
    });
  });

  it('says a granted file is missing', async () => {
    expect(await access(join(docs, 'gone.step'), [docs], posix)).toEqual({ problem: 'missing' });
  });

  it('refuses relative paths and URLs', async () => {
    expect(await access('docs/arm/v3.step', [docs], posix)).toEqual({ problem: 'notGranted' });
    expect(await access(`file://${join(docs, 'arm', 'v3.step')}`, [docs], posix)).toEqual({
      problem: 'notGranted',
    });
  });

  describe('on Windows', () => {
    // A pretend disk: realpath gives each path's real spelling, or fails.
    const disk: Record<string, string> = {
      'c:\\users\\ada\\docs': 'C:\\Users\\Ada\\Docs',
      'c:\\users\\ada\\docs\\plan.pdf': 'C:\\Users\\Ada\\Docs\\plan.pdf',
      'c:\\users\\ada\\docs\\link.pdf': 'C:\\Users\\Ada\\.ssh\\id_rsa',
      'c:\\users\\ada\\docs-evil\\plan.pdf': 'C:\\Users\\Ada\\Docs-evil\\plan.pdf',
      '\\\\nas\\share\\projects': '\\\\nas\\share\\Projects',
      '\\\\nas\\share\\projects\\v3.step': '\\\\nas\\share\\Projects\\v3.step',
    };
    const realpath = vi.fn(async (p: string) => {
      const real = disk[p.toLowerCase().replace(/\//g, '\\')];
      if (!real) throw new Error('ENOENT');
      return real;
    });
    const win32 = { style: 'win32' as const, realpath };
    const grants = ['C:\\Users\\Ada\\Docs'];

    beforeEach(() => {
      realpath.mockClear();
    });

    it('allows a granted file in any case', async () => {
      expect(await access('c:/users/ada/docs/PLAN.PDF', grants, win32)).toEqual({
        path: 'C:\\Users\\Ada\\Docs\\plan.pdf',
      });
    });

    it('refuses the prefix trick, other drives, .. and symlinks out', async () => {
      expect(await access('C:\\Users\\Ada\\Docs-evil\\plan.pdf', grants, win32)).toEqual({
        problem: 'notGranted',
      });
      expect(await access('D:\\Users\\Ada\\Docs\\plan.pdf', grants, win32)).toEqual({
        problem: 'notGranted',
      });
      expect(await access('C:\\Users\\Ada\\Docs\\..\\.ssh\\id_rsa', grants, win32)).toEqual({
        problem: 'notGranted',
      });
      expect(await access('C:\\Users\\Ada\\Docs\\link.pdf', grants, win32)).toEqual({
        problem: 'notGranted',
      });
    });

    it('never looks at a network path, unless it was given a network folder', async () => {
      expect(await access('\\\\evil.example\\share\\x.png', grants, win32)).toEqual({
        problem: 'notGranted',
      });
      expect(await access('\\\\?\\C:\\Users\\Ada\\Docs\\plan.pdf', grants, win32)).toEqual({
        problem: 'notGranted',
      });
      // A folder chosen on a network drive is where it really is: on the server.
      const nas = ['\\\\nas\\share\\Projects'];
      expect(await access('\\\\nas\\share\\Other\\x.png', nas, win32)).toEqual({
        problem: 'notGranted',
      });
      expect(await access('\\\\evil.example\\share\\x.png', nas, win32)).toEqual({
        problem: 'notGranted',
      });
      expect(realpath).not.toHaveBeenCalled();
      expect(await access('\\\\NAS\\share\\projects\\v3.step', nas, win32)).toEqual({
        path: '\\\\nas\\share\\Projects\\v3.step',
      });
    });
  });
});
