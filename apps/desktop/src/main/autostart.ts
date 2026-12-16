/**
 * Start at login (minimised to the tray, with `--hidden`).
 *
 * - Windows: the login item Electron keeps in the registry.
 * - Linux: an XDG autostart entry, `~/.config/autostart/workspace-app.desktop`, which GNOME,
 *   KDE and the others read at login. Electron doesn't do this on Linux, so it's written here.
 *   An AppImage starts from `$APPIMAGE` (its mount point changes every run).
 * - Inside Snap or Flatpak the app can't add itself: the option is off, and says why.
 */
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

export const HIDDEN_ARG = '--hidden';
const FILE_NAME = 'workspace-app.desktop';

export type AutostartSupport = { supported: true } | { supported: false; reason: string };

export function autostartSupport(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): AutostartSupport {
  if (platform === 'win32' || platform === 'darwin') return { supported: true };
  if (platform !== 'linux') return { supported: false, reason: 'Not on this system.' };
  if (env.SNAP) {
    return {
      supported: false,
      reason:
        'The Snap can’t add itself to the apps that start at login. Add it in your system’s Startup Applications.',
    };
  }
  if (env.FLATPAK_ID) {
    return {
      supported: false,
      reason:
        'The Flatpak can’t add itself to the apps that start at login. Add it in your system’s Startup Applications.',
    };
  }
  return { supported: true };
}

/** Where the Linux autostart entry goes (`$XDG_CONFIG_HOME/autostart`). */
export function autostartPath(env: NodeJS.ProcessEnv = process.env): string {
  const config = env.XDG_CONFIG_HOME || join(homedir(), '.config');
  return join(config, 'autostart', FILE_NAME);
}

/** Quote a path for a desktop entry's `Exec` (the spec's rules for arguments). */
function execQuote(arg: string): string {
  if (/^[\w/.+@:,-]+$/.test(arg)) return arg;
  return `"${arg.replace(/(["`$\\])/g, '\\$1')}"`;
}

/** The Linux autostart entry for the app at `execPath` (or the AppImage at `$APPIMAGE`). */
export function autostartEntry(execPath: string, env: NodeJS.ProcessEnv = process.env): string {
  const binary = env.APPIMAGE || execPath;
  return [
    '[Desktop Entry]',
    'Type=Application',
    'Name=Workspace',
    'Comment=Notes, docs and wikis that work offline',
    `Exec=${execQuote(binary)} ${HIDDEN_ARG}`,
    'Icon=workspace-app',
    'Terminal=false',
    'X-GNOME-Autostart-enabled=true',
    '',
  ].join('\n');
}

export interface LoginItems {
  get(): boolean;
  set(openAtLogin: boolean): void;
}

/** Linux: the autostart file is there (and is ours, pointing at a `--hidden` start). */
export function linuxLoginItems(
  execPath: string,
  env: NodeJS.ProcessEnv = process.env,
): LoginItems {
  const path = autostartPath(env);
  return {
    get: () => {
      if (!existsSync(path)) return false;
      try {
        return readFileSync(path, 'utf8').includes(HIDDEN_ARG);
      } catch {
        return false;
      }
    },
    set: (openAtLogin) => {
      if (!openAtLogin) {
        rmSync(path, { force: true });
        return;
      }
      mkdirSync(join(path, '..'), { recursive: true });
      writeFileSync(path, autostartEntry(execPath, env));
    },
  };
}
