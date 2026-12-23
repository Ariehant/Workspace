import {
  BrowserWindow,
  Menu,
  app,
  type BaseWindow,
  type MenuItemConstructorOptions,
} from 'electron';
import { IPC } from '../shared/ipc';
import type { Zoom } from './zoom';

export function buildMenu(
  createWindow: () => BrowserWindow,
  zoom: Zoom,
  isDev: boolean,
  syncNow: () => void,
  quickCapture: () => void,
  lockNow: () => void,
  platform: NodeJS.Platform = process.platform,
): Menu {
  return Menu.buildFromTemplate(
    menuTemplate(createWindow, zoom, isDev, syncNow, quickCapture, lockNow, platform),
  );
}

/**
 * The menu bar. On macOS the first menu is the app's own (About, Settings…, Hide, Quit), there's
 * a Window menu, and labels have no `&` (macOS has no access keys); elsewhere the File menu ends
 * with Quit and About is under Help.
 */
export function menuTemplate(
  createWindow: () => BrowserWindow,
  zoom: Zoom,
  isDev: boolean,
  syncNow: () => void,
  quickCapture: () => void,
  lockNow: () => void,
  platform: NodeJS.Platform,
): MenuItemConstructorOptions[] {
  const mac = platform === 'darwin';
  const send = (command: string) => (_item: unknown, window: BaseWindow | undefined) => {
    if (window instanceof BrowserWindow) window.webContents.send(IPC.command, command);
  };

  const template: MenuItemConstructorOptions[] = [
    {
      label: '&File',
      submenu: [
        { label: 'New Page', click: send('new-page') },
        // The renderer handles the tab shortcuts itself, so the menu only shows them.
        {
          label: 'New Tab',
          accelerator: 'CmdOrCtrl+T',
          registerAccelerator: false,
          click: send('new-tab'),
        },
        {
          id: 'new-window',
          label: 'New Window',
          accelerator: 'CmdOrCtrl+Shift+N',
          click: () => createWindow(),
        },
        { label: 'Quick Capture…', click: () => quickCapture() },
        // Enabled while the lock is set up (index.ts).
        { id: 'lock', label: 'Lock Workspace', enabled: false, click: () => lockNow() },
        { type: 'separator' },
        // A workspace on a server: send and get changes now (like saving a file). The renderer
        // handles Ctrl+S itself, so the menu only shows it.
        {
          label: 'Sync Now',
          accelerator: 'CmdOrCtrl+S',
          registerAccelerator: false,
          click: () => syncNow(),
        },
        { label: 'Sync…', click: send('sync-settings') },
        { type: 'separator' },
        {
          label: 'Close Tab',
          accelerator: 'CmdOrCtrl+W',
          registerAccelerator: false,
          click: send('close-tab'),
        },
        { role: 'close', label: 'Close Window', accelerator: 'CmdOrCtrl+Shift+W' },
        ...(mac ? [] : [{ role: 'quit' } as const]),
      ],
    },
    {
      label: '&Edit',
      submenu: [{ role: 'cut' }, { role: 'copy' }, { role: 'paste' }, { role: 'selectAll' }],
    },
    {
      label: '&View',
      submenu: [
        { label: 'Toggle Sidebar', click: send('toggle-sidebar') },
        { type: 'separator' },
        // Each window handles the zoom keys itself (Ctrl+= too, which Electron's own
        // Zoom In misses on Linux), so the menu only shows them.
        {
          label: 'Actual Size',
          accelerator: 'CmdOrCtrl+0',
          registerAccelerator: false,
          click: () => zoom.reset(),
        },
        {
          label: 'Zoom In',
          accelerator: 'CmdOrCtrl+=',
          registerAccelerator: false,
          click: () => zoom.zoomIn(),
        },
        {
          label: 'Zoom Out',
          accelerator: 'CmdOrCtrl+-',
          registerAccelerator: false,
          click: () => zoom.zoomOut(),
        },
        { type: 'separator' },
        { role: 'togglefullscreen' },
        ...(isDev
          ? ([{ type: 'separator' }, { role: 'reload' }, { role: 'toggleDevTools' }] as const)
          : []),
      ],
    },
    {
      label: '&Go',
      // The renderer handles these shortcuts itself (they also work in the web build),
      // so the menu only shows them.
      submenu: [
        {
          label: 'Search…',
          accelerator: 'CmdOrCtrl+K',
          registerAccelerator: false,
          click: send('quick-find'),
        },
        { type: 'separator' },
        {
          label: 'Back',
          // ⌘[ and ⌘] are the Mac's Back and Forward (the renderer handles both pairs).
          accelerator: mac ? 'Cmd+[' : 'Alt+Left',
          registerAccelerator: false,
          click: send('go-back'),
        },
        {
          label: 'Forward',
          accelerator: mac ? 'Cmd+]' : 'Alt+Right',
          registerAccelerator: false,
          click: send('go-forward'),
        },
        { type: 'separator' },
        {
          label: 'Next Tab',
          accelerator: 'Ctrl+Tab',
          registerAccelerator: false,
          click: send('next-tab'),
        },
        {
          label: 'Previous Tab',
          accelerator: 'Ctrl+Shift+Tab',
          registerAccelerator: false,
          click: send('prev-tab'),
        },
      ],
    },
    ...((mac
      ? [{ role: 'windowMenu' }]
      : [
          {
            label: '&Help',
            submenu: [{ label: `About ${app.getName()}`, role: 'about' }],
          },
        ]) satisfies MenuItemConstructorOptions[]),
  ];
  if (!mac) return template;

  const appMenu: MenuItemConstructorOptions = {
    label: app.getName(),
    submenu: [
      { role: 'about' },
      { type: 'separator' },
      // The renderer handles ⌘, itself (it works in the web build too).
      {
        label: 'Settings…',
        accelerator: 'Cmd+,',
        registerAccelerator: false,
        click: send('settings'),
      },
      { type: 'separator' },
      { role: 'services' },
      { type: 'separator' },
      { role: 'hide' },
      { role: 'hideOthers' },
      { role: 'unhide' },
      { type: 'separator' },
      { role: 'quit' },
    ],
  };
  return [
    appMenu,
    ...template.map((item) =>
      item.label ? { ...item, label: item.label.replace('&', '') } : item,
    ),
  ];
}
