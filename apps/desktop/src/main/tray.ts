/**
 * The app in the tray (the notification area on Windows, the AppIndicator area on Ubuntu):
 * today's events and reminders, Open Workspace, Quick capture, Sync now, Pause / Resume sync,
 * the server on this computer (its status, Start or Stop) and Quit. The desktop service
 * rebuilds it once a minute and when reminders or the server change.
 */
import { readFileSync } from 'node:fs';
import {
  Menu,
  Tray,
  nativeImage,
  type MenuItemConstructorOptions,
  type NativeImage,
} from 'electron';
import iconPath from '../../build/icon.png?asset';
import templatePath from '../../build/trayTemplate.png?asset';
import template2xPath from '../../build/trayTemplate@2x.png?asset';
import type { LocalServerAction, LocalServerInfo } from '../shared/ipc';
import { todayLine, type TodayItem } from './today';

/** How many of today's items the menu lists. */
const MENU_ITEMS = 8;

export interface TrayActions {
  showApp(): void;
  openPage(pageId: string): void;
  quickCapture(): void;
  /** Whether this workspace syncs (Sync Now is shown then). */
  syncing(): boolean;
  syncNow(): void;
  syncPaused(): boolean;
  setSyncPaused(paused: boolean): void;
  /** The server on this computer at its last check (null: none set up). */
  server(): LocalServerInfo | null;
  controlServer(action: LocalServerAction): void;
  quit(): void;
  /** The quick-capture shortcut, shown next to its item (null: none works). */
  captureAccelerator(): string | null;
  /** The app lock: set up, and locked now. */
  lockState(): { on: boolean; locked: boolean };
  lockNow(): void;
}

/** What end-to-end tests read of the tray (Electron's menus can't be read back). */
interface TrayProbe {
  tooltip: string;
  items: { label: string; enabled: boolean; click?: () => void }[];
}

/** The macOS menu bar's template image, at 1x and 2x (macOS tints it; only its alpha counts). */
function templateIcon(path1x: string, path2x: string): NativeImage {
  const image = nativeImage.createEmpty();
  image.addRepresentation({ scaleFactor: 1, buffer: readFileSync(path1x) });
  image.addRepresentation({ scaleFactor: 2, buffer: readFileSync(path2x) });
  image.setTemplateImage(true);
  return image;
}

export class TrayService {
  private tray: Tray | null = null;
  private last: { items: readonly TodayItem[]; now: Date } = { items: [], now: new Date() };

  constructor(private readonly actions: TrayActions) {}

  get active(): boolean {
    return this.tray !== null;
  }

  start(): void {
    if (this.tray) return;
    // macOS: the menu bar's template image (18 and 36 px, tinted by macOS for light and dark).
    const icon =
      process.platform === 'darwin'
        ? templateIcon(templatePath, template2xPath)
        : nativeImage.createFromPath(iconPath).resize({ width: 32, height: 32 });
    this.tray = new Tray(icon);
    // Windows: a click on the icon opens the app (its menu is on a right-click). Ubuntu's
    // AppIndicator shows the menu on any click.
    this.tray.on('click', () => this.actions.showApp());
    this.render(this.last.items, this.last.now);
  }

  stop(): void {
    this.tray?.destroy();
    this.tray = null;
  }

  /** Rebuild the menu and tooltip from today's items. */
  render(items: readonly TodayItem[], now: Date): void {
    this.last = { items, now };
    if (!this.tray) return;
    const lock = this.actions.lockState();
    const line = lock.locked ? 'Workspace is locked' : todayLine(items, now);
    type Entry = Pick<MenuItemConstructorOptions, 'label' | 'enabled' | 'accelerator'> & {
      click?: () => void;
    };
    // While locked, nothing of today's pages: only a way back in, and Quit.
    const entries: (Entry | 'separator')[] = lock.locked
      ? [
          { label: line, enabled: false },
          'separator',
          { label: 'Unlock…', click: () => this.actions.showApp() },
          'separator',
          { label: 'Quit Workspace', click: () => this.actions.quit() },
        ]
      : [
          { label: line, enabled: false },
          ...items.slice(0, MENU_ITEMS).map((item) => ({
            label: `${item.time ?? 'All day'}  ${item.kind === 'reminder' ? '⏰ ' : ''}${item.title}`,
            click: () => this.actions.openPage(item.pageId),
          })),
          ...(items.length > MENU_ITEMS
            ? [{ label: `${items.length - MENU_ITEMS} more…`, click: () => this.actions.showApp() }]
            : []),
          'separator',
          { label: 'Open Workspace', click: () => this.actions.showApp() },
          {
            label: 'Quick Capture…',
            accelerator: this.actions.captureAccelerator() ?? undefined,
            click: () => this.actions.quickCapture(),
          },
          ...(this.actions.syncing()
            ? this.actions.syncPaused()
              ? [{ label: 'Resume Sync', click: () => this.actions.setSyncPaused(false) }]
              : [
                  { label: 'Sync Now', click: () => this.actions.syncNow() },
                  { label: 'Pause Sync', click: () => this.actions.setSyncPaused(true) },
                ]
            : []),
          ...serverEntries(this.actions.server(), (action) => this.actions.controlServer(action)),
          ...(lock.on ? [{ label: 'Lock Workspace', click: () => this.actions.lockNow() }] : []),
          'separator',
          { label: 'Quit Workspace', click: () => this.actions.quit() },
        ];
    const tooltip = `Workspace: ${line}`;
    this.tray.setToolTip(tooltip);
    this.tray.setContextMenu(
      Menu.buildFromTemplate(
        entries.map((entry) =>
          entry === 'separator'
            ? { type: 'separator' }
            : {
                ...entry,
                // `&` marks a mnemonic in Windows menus.
                label: entry.label?.replace(/&/g, '&&'),
                registerAccelerator: false,
                click: entry.click && (() => entry.click!()),
              },
        ),
      ),
    );
    if (process.env.WORKSPACE_E2E) {
      (globalThis as { __tray?: TrayProbe }).__tray = {
        tooltip,
        items: entries
          .filter((entry): entry is Entry => entry !== 'separator')
          .map((entry) => ({
            label: entry.label ?? '',
            enabled: entry.enabled !== false,
            click: entry.click,
          })),
      };
    }
  }
}

const SERVER_STATE: Record<Exclude<LocalServerInfo['state'], 'not-set-up'>, string> = {
  running: 'Running',
  starting: 'Starting…',
  stopped: 'Stopped',
  unhealthy: 'Not answering',
};

/** The server on this computer: its status, and Start or Stop. */
export function serverEntries(
  server: LocalServerInfo | null,
  control: (action: LocalServerAction) => void,
): ({ label: string; enabled?: boolean; click?: () => void } | 'separator')[] {
  if (!server || server.state === 'not-set-up') return [];
  const up = server.state !== 'stopped';
  return [
    'separator',
    { label: `Server: ${SERVER_STATE[server.state]}`, enabled: false },
    up
      ? { label: 'Stop Server', click: () => control('stop') }
      : { label: 'Start Server', click: () => control('start') },
    ...(server.state === 'unhealthy'
      ? [{ label: 'Restart Server', click: () => control('restart') }]
      : []),
  ];
}
