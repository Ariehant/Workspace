import { describe, expect, it } from 'vitest';
import { captureCommand, isClockTime, parseDesktopChange } from './desktop-options';

describe('captureCommand', () => {
  const cmd = (env: NodeJS.ProcessEnv, platform: NodeJS.Platform, exec: string, packaged = true) =>
    captureCommand(env, platform, exec, packaged, '/src/apps/desktop');

  it('names the command for each kind of install', () => {
    expect(cmd({}, 'linux', '/opt/Workspace/workspace-app')).toBe('workspace-app --capture');
    expect(cmd({ APPIMAGE: '/home/a/Workspace 1.AppImage' }, 'linux', '/tmp/.mount/x')).toBe(
      '"/home/a/Workspace 1.AppImage" --capture',
    );
    expect(cmd({ SNAP: '/snap/workspace-app/3' }, 'linux', '/snap/x')).toBe(
      'workspace-app --capture',
    );
    expect(cmd({ FLATPAK_ID: 'io.github.ariehant.workspace' }, 'linux', '/app/x')).toBe(
      'flatpak run io.github.ariehant.workspace --capture',
    );
    expect(
      cmd({}, 'win32', 'C:\\Users\\Ada\\AppData\\Local\\Programs\\Workspace\\Workspace.exe'),
    ).toBe('"C:\\Users\\Ada\\AppData\\Local\\Programs\\Workspace\\Workspace.exe" --capture');
    expect(cmd({}, 'linux', '/repo/electron', false)).toBe(
      '/repo/electron /src/apps/desktop --capture',
    );
  });
});

describe('parseDesktopChange', () => {
  it('takes only what Settings may change', () => {
    expect(parseDesktopChange({ kind: 'keepInTray', value: false })).toEqual({
      kind: 'keepInTray',
      value: false,
    });
    expect(parseDesktopChange({ kind: 'morningSummary', value: '07:30' })).toEqual({
      kind: 'morningSummary',
      value: '07:30',
    });
    expect(parseDesktopChange({ kind: 'morningSummary', value: null })?.kind).toBe(
      'morningSummary',
    );
    expect(
      parseDesktopChange({ kind: 'captureShortcut', value: 'CommandOrControl+Alt+N' }),
    ).not.toBeNull();
    expect(parseDesktopChange({ kind: 'keepInTray', value: 'yes' })).toBeNull();
    expect(parseDesktopChange({ kind: 'morningSummary', value: '25:00' })).toBeNull();
    expect(parseDesktopChange({ kind: 'captureShortcut', value: 'Ctrl+N; rm -rf' })).toBeNull();
    expect(parseDesktopChange({ kind: 'lock', value: true })).toBeNull();
    expect(parseDesktopChange(null)).toBeNull();
  });

  it('knows a 24-hour time', () => {
    expect(isClockTime('00:00')).toBe(true);
    expect(isClockTime('23:59')).toBe(true);
    expect(isClockTime('9:00')).toBe(false);
    expect(isClockTime('24:00')).toBe(false);
  });
});
