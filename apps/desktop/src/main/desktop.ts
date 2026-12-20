/**
 * The app as a resident of the computer: in the tray (still running when its windows close),
 * starting at login, a morning summary, and quick capture from anywhere (a shortcut, the tray,
 * `workspace-app --capture`). Settings → This computer changes these.
 */
import type { DocManager, SqliteStore } from '@workspace/storage-local';
import type { BrowserWindow } from 'electron';
import { Notification, app, globalShortcut } from 'electron';
import { ipcHandle, ipcOn } from './ipc-guard';
import {
  IPC,
  type DesktopChange,
  type DesktopInfo,
  type LocalServerAction,
  type LocalServerInfo,
  type ShortcutState,
} from '../shared/ipc';
import { CAPTURE_ARG, captureCommand, parseDesktopChange } from './desktop-options';
import { HIDDEN_ARG, autostartSupport, linuxLoginItems, type LoginItems } from './autostart';
import { dayRange, morningSummary, summaryDue, todayItems, type TodayItem } from './today';
import { TrayService } from './tray';

export { CAPTURE_ARG, HIDDEN_ARG };

/** Settings this computer keeps. */
export const DESKTOP_SETTING = {
  keepInTray: 'desktop.keepInTray',
  morningSummary: 'desktop.morningSummary',
  morningSummaryShown: 'desktop.morningSummaryShown',
  captureShortcut: 'desktop.captureShortcut',
  trayHintShown: 'desktop.trayHintShown',
} as const;

export const DEFAULT_SUMMARY_TIME = '09:00';
export const DEFAULT_CAPTURE_SHORTCUT = 'CommandOrControl+Alt+N';

const e2e = Boolean(process.env.WORKSPACE_E2E);

export interface DesktopDeps {
  store: SqliteStore;
  manager: DocManager;
  /** The app's own windows (not the capture or print windows). */
  mainWindows(): BrowserWindow[];
  createWindow(pageId?: string): BrowserWindow;
  createCaptureWindow(): BrowserWindow;
  /** Show this page in a window (opening one if none is). */
  openPage(pageId: string): void;
  syncing(): boolean;
  syncNow(): void;
  syncPaused(): boolean;
  setSyncPaused(paused: boolean): void;
  /** The server on this computer at its last check (null: none set up). */
  server(): LocalServerInfo | null;
  controlServer(action: LocalServerAction): void;
  lockState(): { on: boolean; locked: boolean };
  lockNow(): void;
}

export class DesktopService {
  readonly tray: TrayService;
  private readonly login: LoginItems | null;
  private timer: ReturnType<typeof setInterval> | undefined;
  private changeTimer: ReturnType<typeof setTimeout> | undefined;
  private capture: BrowserWindow | null = null;
  private shortcut: { accelerator: string | null; state: ShortcutState } = {
    accelerator: null,
    state: 'off',
  };
  /** Notifications must be referenced or they can be garbage-collected before a click. */
  private readonly live = new Set<Notification>();

  constructor(private readonly deps: DesktopDeps) {
    this.tray = new TrayService({
      showApp: () => this.showApp(),
      openPage: (pageId) => deps.openPage(pageId),
      quickCapture: () => this.openCapture(),
      syncing: () => deps.syncing(),
      syncNow: () => deps.syncNow(),
      syncPaused: () => deps.syncPaused(),
      setSyncPaused: (paused) => {
        deps.setSyncPaused(paused);
        setTimeout(this.refresh, 300);
      },
      server: () => deps.server(),
      controlServer: (action) => deps.controlServer(action),
      quit: () => app.quit(),
      lockState: () => deps.lockState(),
      lockNow: () => deps.lockNow(),
      captureAccelerator: () =>
        this.shortcut.state === 'works' ? this.shortcut.accelerator : null,
    });
    const support = autostartSupport();
    this.login = !support.supported
      ? null
      : process.platform === 'linux'
        ? linuxLoginItems(process.execPath)
        : {
            get: () => app.getLoginItemSettings({ args: [HIDDEN_ARG] }).openAtLogin,
            set: (openAtLogin) => app.setLoginItemSettings({ openAtLogin, args: [HIDDEN_ARG] }),
          };
  }

  /** Whether closing the last window keeps the app running (in the tray). */
  keepInTray(): boolean {
    return this.deps.store.getSetting<boolean>(DESKTOP_SETTING.keepInTray) ?? !e2e;
  }

  start(): void {
    if (this.keepInTray()) this.tray.start();
    this.registerShortcut(this.captureShortcut());
    // An AppImage moved since the autostart entry was written: point it at where it is now.
    if (process.platform === 'linux' && this.login?.get()) this.login.set(true);
    this.refresh();
    this.timer = setInterval(this.refresh, 60_000);
    // Tests refresh the tray at once rather than wait for the minute.
    if (e2e) (globalThis as { __desktopRefresh?: () => void }).__desktopRefresh = this.refresh;
  }

  stop(): void {
    clearInterval(this.timer);
    clearTimeout(this.changeTimer);
    globalShortcut.unregisterAll();
    this.tray.stop();
  }

  /** Reminders or dates changed: refresh soon (edits come in bursts). */
  changed(): void {
    clearTimeout(this.changeTimer);
    this.changeTimer = setTimeout(this.refresh, 500);
  }

  /** Today's items changed (or a minute passed): the tray, and the morning summary if due. */
  refresh = (): void => {
    const now = new Date();
    let items: TodayItem[];
    try {
      items = this.today(now);
    } catch (error) {
      // The store is closed (quitting, restoring).
      console.error('desktop: today’s items', error);
      return;
    }
    this.tray.render(items, now);
    this.maybeSummary(items, now);
  };

  private today(now: Date): TodayItem[] {
    const { from, to, end } = dayRange(now);
    this.deps.manager.indexRowDatesOnce();
    const events = this.deps.store.upcomingEvents(from, to, 50);
    const reminders = this.deps.store
      .upcomingReminders(Date.now(), 50)
      .filter((r) => r.fireAt < end);
    return todayItems(events, reminders, now);
  }

  private summaryTime(): string | null {
    const time = this.deps.store.getSetting<string | null>(DESKTOP_SETTING.morningSummary);
    return time === undefined ? (e2e ? null : DEFAULT_SUMMARY_TIME) : time;
  }

  private maybeSummary(items: readonly TodayItem[], now: Date): void {
    const shown = this.deps.store.getSetting<string>(DESKTOP_SETTING.morningSummaryShown) ?? null;
    if (!summaryDue(this.summaryTime(), shown, now)) return;
    this.deps.store.setSetting(DESKTOP_SETTING.morningSummaryShown, dayRange(now).from);
    const summary = morningSummary(items);
    if (!summary) return;
    // While locked: the counts, not the titles.
    const body = this.deps.lockState().locked ? 'Unlock Workspace to see them.' : summary.body;
    this.notify(summary.title, body, () => this.showApp());
  }

  /** Bring the app forward: its first window, or a new one. */
  showApp(): void {
    const window = this.deps.mainWindows()[0] ?? this.deps.createWindow();
    if (window.isMinimized()) window.restore();
    window.show();
    window.focus();
  }

  /** The quick-capture window (one at a time). */
  openCapture(): void {
    if (this.capture && !this.capture.isDestroyed()) {
      this.capture.show();
      this.capture.focus();
      return;
    }
    const window = this.deps.createCaptureWindow();
    this.capture = window;
    window.on('closed', () => {
      if (this.capture === window) this.capture = null;
    });
  }

  isCaptureWindow(window: BrowserWindow): boolean {
    return window === this.capture;
  }

  /**
   * The last window closed. True: keep running in the tray (the first time, a notification
   * says so); false: quit as before.
   */
  keepRunning(): boolean {
    if (!this.keepInTray() || !this.tray.active) return false;
    if (!this.deps.store.getSetting<boolean>(DESKTOP_SETTING.trayHintShown)) {
      this.deps.store.setSetting(DESKTOP_SETTING.trayHintShown, true);
      this.notify(
        'Workspace is still running',
        'It’s in the tray, with today’s reminders. Quit it from there, or turn this off in Settings → This computer.',
        () => this.showApp(),
      );
    }
    return true;
  }

  private captureShortcut(): string | null {
    const saved = this.deps.store.getSetting<string | null>(DESKTOP_SETTING.captureShortcut);
    return saved === undefined ? DEFAULT_CAPTURE_SHORTCUT : saved;
  }

  private registerShortcut(accelerator: string | null): void {
    if (this.shortcut.accelerator && this.shortcut.state !== 'invalid') {
      globalShortcut.unregister(this.shortcut.accelerator);
    }
    if (!accelerator) {
      this.shortcut = { accelerator: null, state: 'off' };
      return;
    }
    let registered: boolean;
    try {
      registered = globalShortcut.register(accelerator, () => this.openCapture());
    } catch {
      this.shortcut = { accelerator, state: 'invalid' };
      return;
    }
    const wayland = process.platform === 'linux' && process.env.XDG_SESSION_TYPE === 'wayland';
    this.shortcut = {
      accelerator,
      state: !registered ? 'taken' : wayland ? 'wayland' : 'works',
    };
  }

  info(): DesktopInfo {
    const support = autostartSupport();
    return {
      keepInTray: this.keepInTray(),
      openAtLogin: this.login?.get() ?? false,
      loginUnsupported: support.supported ? null : support.reason,
      morningSummary: this.summaryTime(),
      captureShortcut: this.shortcut.accelerator,
      shortcutState: this.shortcut.state,
      captureCommand: captureCommand(
        process.env,
        process.platform,
        process.execPath,
        app.isPackaged,
        app.getAppPath(),
      ),
    };
  }

  set(change: DesktopChange): DesktopInfo {
    const { store } = this.deps;
    switch (change.kind) {
      case 'keepInTray':
        store.setSetting(DESKTOP_SETTING.keepInTray, change.value);
        if (change.value) this.tray.start();
        else this.tray.stop();
        break;
      case 'openAtLogin':
        this.login?.set(change.value);
        break;
      case 'morningSummary':
        store.setSetting(DESKTOP_SETTING.morningSummary, change.value);
        // A time changed today is next due tomorrow, not straight away.
        store.setSetting(DESKTOP_SETTING.morningSummaryShown, dayRange(new Date()).from);
        break;
      case 'captureShortcut':
        store.setSetting(DESKTOP_SETTING.captureShortcut, change.value);
        this.registerShortcut(change.value);
        this.refresh();
        break;
    }
    return this.info();
  }

  private notify(title: string, body: string, onClick: () => void): void {
    if (e2e) {
      ((globalThis as { __notifications?: unknown[] }).__notifications ??= []).push({
        title,
        body,
      });
    }
    if (!Notification.isSupported()) return;
    const notification = new Notification({ title, body });
    this.live.add(notification);
    notification.on('click', onClick);
    notification.on('close', () => this.live.delete(notification));
    notification.show();
  }
}

export function registerDesktopIpc(desktop: DesktopService): void {
  ipcHandle(IPC.desktopGet, () => desktop.info());
  ipcHandle(IPC.desktopSet, (_event, value: unknown) => {
    const change = parseDesktopChange(value);
    return change ? desktop.set(change) : desktop.info();
  });
  ipcOn(IPC.captureOpen, () => desktop.openCapture());
}
