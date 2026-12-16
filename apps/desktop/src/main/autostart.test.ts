import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { autostartEntry, autostartPath, autostartSupport, linuxLoginItems } from './autostart';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('autostart', () => {
  it('is supported on Windows and Linux, not in a Snap or Flatpak', () => {
    expect(autostartSupport({}, 'win32')).toEqual({ supported: true });
    expect(autostartSupport({}, 'linux')).toEqual({ supported: true });
    expect(autostartSupport({ SNAP: '/snap/workspace-app/1' }, 'linux').supported).toBe(false);
    expect(
      autostartSupport({ FLATPAK_ID: 'io.github.ariehant.workspace' }, 'linux').supported,
    ).toBe(false);
  });

  it('starts the app hidden, or the AppImage from $APPIMAGE', () => {
    expect(autostartEntry('/opt/Workspace/workspace-app', {})).toContain(
      'Exec=/opt/Workspace/workspace-app --hidden',
    );
    expect(
      autostartEntry('/tmp/.mount_abc/workspace-app', {
        APPIMAGE: '/home/a/Apps/Workspace 1.AppImage',
      }),
    ).toContain('Exec="/home/a/Apps/Workspace 1.AppImage" --hidden');
  });

  it('writes and removes ~/.config/autostart/workspace-app.desktop', () => {
    const config = mkdtempSync(join(tmpdir(), 'autostart-'));
    dirs.push(config);
    const env = { XDG_CONFIG_HOME: config };
    const items = linuxLoginItems('/opt/Workspace/workspace-app', env);
    expect(autostartPath(env)).toBe(join(config, 'autostart', 'workspace-app.desktop'));
    expect(items.get()).toBe(false);
    items.set(true);
    expect(items.get()).toBe(true);
    expect(readFileSync(autostartPath(env), 'utf8')).toMatch(
      /^\[Desktop Entry\]\nType=Application/,
    );
    items.set(false);
    expect(items.get()).toBe(false);
    items.set(false);
  });
});
