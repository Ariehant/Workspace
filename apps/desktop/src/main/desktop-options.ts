/** Quick capture's command and what Settings → This computer may change (no Electron here). */
import type { DesktopChange } from '../shared/ipc';

export const CAPTURE_ARG = '--capture';

/** The command that opens quick capture, for a shortcut set in the system's own settings. */
export function captureCommand(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
  execPath: string,
  packaged: boolean,
  appPath: string,
): string {
  const quote = (s: string) => (/^[\w/.+@:,-]+$/.test(s) ? s : `"${s}"`);
  if (env.APPIMAGE) return `${quote(env.APPIMAGE)} ${CAPTURE_ARG}`;
  if (env.SNAP) return `workspace-app ${CAPTURE_ARG}`;
  if (env.FLATPAK_ID) return `flatpak run ${env.FLATPAK_ID} ${CAPTURE_ARG}`;
  if (!packaged) return `${quote(execPath)} ${quote(appPath)} ${CAPTURE_ARG}`;
  // The .deb links /usr/bin/workspace-app to the app.
  if (platform === 'linux' && execPath.startsWith('/opt/')) return `workspace-app ${CAPTURE_ARG}`;
  return `${quote(execPath)} ${CAPTURE_ARG}`;
}

/** `HH:MM` on a 24-hour clock. */
export const isClockTime = (value: unknown): value is string =>
  typeof value === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(value);

/** What Settings → This computer may change (anything else from the renderer is ignored). */
export function parseDesktopChange(value: unknown): DesktopChange | null {
  if (!value || typeof value !== 'object') return null;
  const change = value as { kind?: unknown; value?: unknown };
  switch (change.kind) {
    case 'keepInTray':
    case 'openAtLogin':
      return typeof change.value === 'boolean' ? { kind: change.kind, value: change.value } : null;
    case 'morningSummary':
      return change.value === null || isClockTime(change.value)
        ? { kind: 'morningSummary', value: change.value }
        : null;
    case 'captureShortcut':
      return change.value === null ||
        (typeof change.value === 'string' &&
          change.value.length <= 64 &&
          /^[\w+]+$/.test(change.value))
        ? { kind: 'captureShortcut', value: change.value }
        : null;
    default:
      return null;
  }
}
