/**
 * Whether Workspace is locked (Settings → This computer → Lock), for the parts of the main
 * process that show something outside a window: notifications and the tray say nothing of a
 * page while it's locked. Kept apart from lock.ts so they needn't import Electron's lock code.
 */
export const lockState = { locked: false };

/** A notification's title and body, or a plain one while locked. */
export function lockedNotice(
  notice: { title: string; body: string },
  plain = 'A new notification',
): { title: string; body: string } {
  return lockState.locked ? { title: 'Workspace', body: plain } : notice;
}
