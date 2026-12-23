import { homedir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { macPath, resolveDataDir } from './paths';

describe('resolveDataDir', () => {
  it('uses ~/.local/share on Linux, or $XDG_DATA_HOME', () => {
    expect(resolveDataDir({}, 'linux')).toBe(join(homedir(), '.local', 'share', 'workspace-app'));
    expect(resolveDataDir({ XDG_DATA_HOME: '/data' }, 'linux')).toBe(
      join('/data', 'workspace-app'),
    );
  });

  it('uses %APPDATA% on Windows, not the XDG folders', () => {
    const appData = 'C:\\Users\\ada\\AppData\\Roaming';
    expect(resolveDataDir({ APPDATA: appData, XDG_DATA_HOME: '/data' }, 'win32')).toBe(
      join(appData, 'workspace-app'),
    );
    expect(resolveDataDir({}, 'win32')).toBe(
      join(homedir(), 'AppData', 'Roaming', 'workspace-app'),
    );
  });

  it('uses ~/Library/Application Support on macOS, not the XDG folders', () => {
    expect(resolveDataDir({ XDG_DATA_HOME: '/data' }, 'darwin')).toBe(
      join(homedir(), 'Library', 'Application Support', 'workspace-app'),
    );
  });

  it('lets WORKSPACE_DATA_DIR override it everywhere', () => {
    for (const platform of ['linux', 'win32', 'darwin'] as const) {
      expect(resolveDataDir({ WORKSPACE_DATA_DIR: '/tmp/ws', APPDATA: 'x' }, platform)).toBe(
        '/tmp/ws',
      );
    }
  });
});

describe('macPath', () => {
  it('adds Homebrew and Docker Desktop to the Finder’s bare PATH, once', () => {
    expect(macPath('/usr/bin:/bin:/usr/sbin:/sbin')).toBe(
      '/usr/bin:/bin:/usr/sbin:/sbin:/usr/local/bin:/opt/homebrew/bin:/Applications/Docker.app/Contents/Resources/bin',
    );
    expect(
      macPath('/opt/homebrew/bin:/usr/bin')
        .split(':')
        .filter((d) => d === '/opt/homebrew/bin'),
    ).toHaveLength(1);
    expect(macPath(undefined).startsWith('/usr/local/bin')).toBe(true);
  });
});
