import type { Reminder, SqliteStore } from '@workspace/storage-local';
import { BrowserWindow, Notification } from 'electron';
import { IPC } from '../shared/ipc';
import { lockState, lockedNotice } from './lock-state';

/** Re-check at least this often, so clock changes and sleep/resume are picked up. */
const MAX_WAIT_MS = 60_000;

/**
 * Shows desktop notifications for due `@remind` mentions. Reminders that came due
 * while the app was closed fire on the next start.
 */
export class ReminderScheduler {
  private timer: ReturnType<typeof setTimeout> | undefined;
  /** Notifications must be referenced or they can be garbage-collected before a click. */
  private readonly live = new Set<Notification>();
  /** Reminders already shown another way (the server's copy): not shown again. */
  shownElsewhere: (reminder: Reminder) => boolean = () => false;

  constructor(private readonly store: SqliteStore) {}

  /** Fire anything due now, then sleep until the next reminder. */
  check = (): void => {
    clearTimeout(this.timer);
    for (const reminder of this.store.dueReminders(Date.now())) {
      this.store.markReminderFired(reminder);
      if (!this.shownElsewhere(reminder)) this.notify(reminder);
    }
    const next = this.store.nextReminderAt();
    const wait =
      next === null ? MAX_WAIT_MS : Math.max(0, Math.min(next - Date.now(), MAX_WAIT_MS));
    this.timer = setTimeout(this.check, wait);
  };

  stop(): void {
    clearTimeout(this.timer);
  }

  private notify(reminder: Reminder): void {
    // While locked, a reminder says nothing of its page.
    const { title, body } = lockedNotice(
      { title: reminder.pageTitle || 'Untitled', body: reminder.text || 'Reminder' },
      'A reminder',
    );
    if (process.env.WORKSPACE_E2E) {
      // Lets end-to-end tests observe notifications without a notification daemon.
      ((globalThis as { __notifications?: unknown[] }).__notifications ??= []).push({
        title,
        body,
        pageId: reminder.pageId,
      });
    }
    if (!Notification.isSupported()) return;
    const notification = new Notification({
      title: lockState.locked ? title : `⏰ ${title}`,
      body,
    });
    this.live.add(notification);
    notification.on('click', () => openPage(reminder.pageId));
    notification.on('close', () => this.live.delete(notification));
    notification.show();
  }
}

/**
 * The app's own windows (not quick capture or a print window), and how to open one when
 * none is (the app is in the tray). Set by index.ts.
 */
export const appWindows = {
  list: (): BrowserWindow[] => BrowserWindow.getAllWindows(),
  create: (_pageId: string): void => {},
};

/**
 * Bring a window forward (the focused one, else the first) and show the page in it; with no
 * window open, open one on the page.
 */
export function openPage(
  pageId: string,
  blockId: string | null = null,
  target?: BrowserWindow,
): void {
  const windows = appWindows.list();
  const focused = BrowserWindow.getFocusedWindow();
  const window = target ?? (focused && windows.includes(focused) ? focused : windows[0]);
  if (!window) {
    appWindows.create(pageId);
    return;
  }
  if (window.isMinimized()) window.restore();
  window.show();
  window.focus();
  window.webContents.send(IPC.navigate, pageId, blockId);
}
