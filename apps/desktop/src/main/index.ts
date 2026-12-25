import { existsSync, mkdirSync, readFileSync, renameSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';
import { LINK_SCHEME, parsePageUrl } from '@workspace/core';
import {
  DocManager,
  FileStore,
  SqliteStore,
  readBackupManifest,
  restoreBackup,
} from '@workspace/storage-local';
import { unzipSync } from 'fflate';
import { limitPermissions } from '@workspace/hub/permissions';
import {
  BrowserWindow,
  Menu,
  app,
  nativeTheme,
  net,
  powerMonitor,
  session,
  shell,
  utilityProcess,
} from 'electron';
import { ipcHandle } from './ipc-guard';
import { IPC, type ThemeSource } from '../shared/ipc';
import { createAutomations } from './automations';
import { CAPTURE_ARG, DesktopService, HIDDEN_ARG, registerDesktopIpc } from './desktop';
import { LockService, registerLockIpc } from './lock';
import { checkSecureCore } from './secure-core-check';
import { asideDir, registerExport } from './export';
import { registerFileScheme, registerFiles } from './files';
import { registerLinkedFiles } from './linked-files';
import { registerImport } from './import';
import { TeammatesSshControl } from './teammates-ssh';
import { ServerAutomation } from './server-auto';
import { LocalServer } from './server-setup';
import { BuiltinServer, serverEngine, type ServerChild } from './builtin-server';
import { localUserId, registerIpc } from './ipc';
import { registerNotifications } from './notifications';
import { registerPresence } from './presence';
import { ReminderScheduler, appWindows, openPage } from './reminders';
import { buildMenu } from './menu';
import { macPath, resolveDataDir } from './paths';
import { broadcastSync, isRemoteSetup, registerSyncIpc } from './sync/ipc';
import { SyncService, type CarrySettings } from './sync/service';
import { registerUpdates } from './updates';
import { createZoom } from './zoom';

// `--print-version`: print the version and exit (install and update checks).
if (process.argv.includes('--print-version')) {
  process.stdout.write(`${app.getVersion()}\n`);
  process.exit(0);
}

const isDev = !app.isPackaged && Boolean(process.env.ELECTRON_RENDERER_URL);
/** `--smoke-test`: start, wait for the UI to render, then exit 0 (or 1 on timeout). */
const smokeTest = process.argv.includes('--smoke-test');

if (smokeTest) {
  // Fail fast instead of showing an error dialog nobody can dismiss.
  process.on('uncaughtException', (error) => {
    console.error('smoke-test: uncaught exception', error);
    app.exit(1);
  });
}

// A Mac app opened from the Finder doesn't get the Terminal's PATH (docker, Homebrew's ssh).
if (process.platform === 'darwin') process.env.PATH = macPath(process.env.PATH);

const dataDir = resolveDataDir();
mkdirSync(dataDir, { recursive: true });
if (process.env.WORKSPACE_DATA_DIR) {
  // Keep Chromium's profile (and the single-instance lock) with the custom data dir.
  app.setPath('userData', join(dataDir, 'chromium'));
}

// Windows shows notifications (automations, reminders) under the app's AppUserModelID, which must
// match the one the installer gives its Start menu shortcut: the appId in electron-builder.yml.
if (process.platform === 'win32') app.setAppUserModelId('io.github.ariehant.workspace');

// One process owns the database; a second launch focuses the existing window.
if (!app.requestSingleInstanceLock()) {
  app.quit();
  process.exit(0);
}

const dbPath = join(dataDir, 'workspace.db');
/** Set once the first-run welcome was shown (the renderer's `SETTING.welcomed`). */
const WELCOMED = 'app.welcomed';
const store = new SqliteStore(dbPath);
// The tests start on a new workspace each time: they skip the first-run welcome, except the
// one that tests it.
if (
  process.env.WORKSPACE_E2E &&
  !process.env.WORKSPACE_E2E_WELCOME &&
  store.getSetting(WELCOMED) === undefined
) {
  store.setSetting(WELCOMED, true);
}
// Before any window: if the lock is on, the app starts locked.
const lock = new LockService(store);
const reminders = new ReminderScheduler(store);
/** The tray, start at login, the morning summary and quick capture (set up once ready). */
let desktop: DesktopService | undefined;
// Tests shorten the page-history session so versions appear within a test.
const versionInterval = Number(process.env.WORKSPACE_VERSION_INTERVAL_MS);
const manager = new DocManager(store, {
  onRemindersChanged: () => {
    reminders.check();
    desktop?.changed();
  },
  // While syncing, only this person's own @remind mentions remind them here.
  reminderOwner: (): string | null => sync.syncedUser()?.id ?? null,
  versionIntervalMs:
    Number.isFinite(versionInterval) && versionInterval > 0 ? versionInterval : undefined,
});
const files = new FileStore(dataDir, store);
registerFileScheme();
const sync = new SyncService({
  store,
  manager,
  files,
  broadcast: broadcastSync,
  openExternal: (url) =>
    // Tests: play the browser's part (follow the sign-in redirects) without a browser.
    process.env.WORKSPACE_E2E && process.env.WORKSPACE_E2E_FOLLOW_LINKS
      ? fetch(url).then((response) => void response.body?.cancel())
      : shell.openExternal(url),
  replaceWorkspace: (settings) => replaceWorkspace(settings),
});
// A workspace that isn't synced runs its own automations (the server does while syncing).
const automations = createAutomations(manager, store, sync);
const zoom = createZoom(store);

interface WindowBounds {
  x?: number;
  y?: number;
  width: number;
  height: number;
  maximized?: boolean;
}

const preloadPath = fileURLToPath(new URL('../preload/index.cjs', import.meta.url));
const rendererPath = fileURLToPath(new URL('../renderer/index.html', import.meta.url));

function backgroundColor(): string {
  return nativeTheme.shouldUseDarkColors ? '#191919' : '#ffffff';
}

/** The app's own windows (not quick capture's, not the print windows). */
const mainWindows = new Set<BrowserWindow>();
appWindows.list = () => [...mainWindows].filter((window) => !window.isDestroyed());
appWindows.create = (pageId) => void createWindow(pageId);

/** Open a window; with `pageId` it starts on that page (passed in the URL hash). */
function createWindow(pageId?: string): BrowserWindow {
  const saved = store.getSetting<WindowBounds>('window.bounds');
  const hasOtherWindows = mainWindows.size > 0;
  const window = new BrowserWindow({
    width: saved?.width ?? 1280,
    height: saved?.height ?? 820,
    // Cascade new windows instead of stacking them exactly.
    ...(saved?.x !== undefined && !hasOtherWindows ? { x: saved.x, y: saved.y } : {}),
    minWidth: 640,
    minHeight: 400,
    show: false,
    title: app.getName(),
    backgroundColor: backgroundColor(),
    autoHideMenuBar: true,
    webPreferences: {
      preload: preloadPath,
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      spellcheck: true,
      // Zoom is set per window (all the same level), so the print window keeps 100%.
      zoomMode: 'isolated',
    },
  });
  zoom.attach(window);
  mainWindows.add(window);
  window.on('closed', () => mainWindows.delete(window));

  if (saved?.maximized && !hasOtherWindows) window.maximize();
  window.once('ready-to-show', () => window.show());

  const saveBounds = () => {
    if (window.isDestroyed()) return;
    store.setSetting('window.bounds', {
      ...window.getNormalBounds(),
      maximized: window.isMaximized(),
    });
  };
  window.on('close', saveBounds);

  loadRenderer(window, pageId ? `page=${encodeURIComponent(pageId)}` : '');
  return window;
}

function loadRenderer(window: BrowserWindow, hash: string): void {
  if (isDev) void window.loadURL(`${process.env.ELECTRON_RENDERER_URL!}${hash ? `#${hash}` : ''}`);
  else void window.loadFile(rendererPath, hash ? { hash } : undefined);
}

/** A hidden window that renders a page for printing to PDF. */
function createPrintWindow(hash: string): BrowserWindow {
  const window = new BrowserWindow({
    show: false,
    width: 900,
    height: 1200,
    backgroundColor: '#ffffff',
    webPreferences: {
      preload: preloadPath,
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      zoomMode: 'isolated',
    },
  });
  loadRenderer(window, hash);
  return window;
}

/** Quick capture: a small window over the others that adds a page or a row. */
function createCaptureWindow(): BrowserWindow {
  const window = new BrowserWindow({
    width: 560,
    height: 340,
    show: false,
    resizable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    alwaysOnTop: true,
    title: 'Quick capture',
    backgroundColor: backgroundColor(),
    webPreferences: {
      preload: preloadPath,
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      spellcheck: true,
      zoomMode: 'isolated',
    },
  });
  window.removeMenu();
  window.once('ready-to-show', () => {
    window.show();
    window.focus();
  });
  loadRenderer(window, 'capture');
  return window;
}

let restoring = false;

/**
 * Replace the workspace with a backup: close everything, move the current database and
 * files aside (into the data dir), restore into the now-empty workspace, rebuild the
 * search index, and restart. If anything fails, the old workspace is put back.
 */
function restoreWorkspace(path: string): void {
  const entries = new Map(Object.entries(unzipSync(readFileSync(path))));
  readBackupManifest(entries); // a readable error before anything is touched
  restoring = true;
  reminders.stop();
  desktop?.stop();
  automations.close();
  // Before the database closes: every workspace syncs (with the local hub, at least), and a
  // send from its outbox would read the closed database.
  sync.stop();
  for (const window of BrowserWindow.getAllWindows()) window.destroy();
  manager.close();
  store.close();
  const aside = asideDir(dataDir);
  mkdirSync(aside, { recursive: true });
  const moved = ['workspace.db', 'workspace.db-wal', 'workspace.db-shm', 'files'].filter((name) =>
    existsSync(join(dataDir, name)),
  );
  for (const name of moved) renameSync(join(dataDir, name), join(aside, name));
  try {
    const fresh = new SqliteStore(dbPath);
    const freshFiles = new FileStore(dataDir, fresh);
    restoreBackup(entries, fresh, freshFiles.dir);
    // Not a new install: no welcome after the restart.
    fresh.setSetting(WELCOMED, true);
    const indexer = new DocManager(fresh);
    indexer.reindexAll();
    indexer.close();
    fresh.close();
  } catch (error) {
    console.error('Restore failed; putting the workspace back', error);
    for (const name of ['workspace.db', 'workspace.db-wal', 'workspace.db-shm', 'files']) {
      rmSync(join(dataDir, name), { recursive: true, force: true });
    }
    for (const name of moved) renameSync(join(aside, name), join(dataDir, name));
  }
  // Tests launch the app again themselves.
  if (!process.env.WORKSPACE_E2E) app.relaunch();
  // `app.exit` skips will-quit, and with it the watchdog a quit starts.
  endIfStuck();
  app.exit(0);
}

/**
 * Take a server's workspace instead of this device's: like a restore, the current
 * database and files are moved aside (kept in the data dir), and the app restarts on
 * an empty database that holds only the sync settings; the pages then arrive by sync.
 */
function replaceWorkspace(settings: CarrySettings): void {
  restoring = true;
  reminders.stop();
  desktop?.stop();
  automations.close();
  sync.stop();
  for (const window of BrowserWindow.getAllWindows()) window.destroy();
  manager.close();
  store.close();
  const aside = asideDir(dataDir);
  mkdirSync(aside, { recursive: true });
  for (const name of ['workspace.db', 'workspace.db-wal', 'workspace.db-shm', 'files']) {
    if (existsSync(join(dataDir, name))) renameSync(join(dataDir, name), join(aside, name));
  }
  const fresh = new SqliteStore(dbPath);
  for (const [key, value] of Object.entries(settings)) {
    if (value !== null && value !== undefined) fresh.setSetting(key, value);
  }
  fresh.setSetting(WELCOMED, true);
  fresh.close();
  if (!process.env.WORKSPACE_E2E) app.relaunch();
  endIfStuck();
  app.exit(0);
}

/**
 * Sync replaced a doc with the server's copy, or took it away (access changed): what the
 * windows show of it is out of date, so they load again. (Page trees are swapped in
 * place by the doc manager.)
 */
let reloadTimer: ReturnType<typeof setTimeout> | null = null;
manager.onReset(() => {
  reloadTimer ??= setTimeout(() => {
    reloadTimer = null;
    for (const window of BrowserWindow.getAllWindows()) {
      if (!window.isDestroyed()) window.webContents.reload();
    }
  }, 300);
});

/** Show the page a `workspace://` link points to; `false` if it isn't one. */
function openLink(url: string, target?: BrowserWindow): boolean {
  const link = parsePageUrl(url);
  if (!link) return false;
  openPage(link.pageId, link.blockId, target);
  return true;
}

// Keep the app on its own page: workspace:// links open inside it, web links in the
// default browser.
app.on('web-contents-created', (_event, contents) => {
  contents.setWindowOpenHandler(({ url }) => {
    if (openLink(url, BrowserWindow.fromWebContents(contents) ?? undefined))
      return { action: 'deny' };
    if (/^https?:\/\//.test(url)) void shell.openExternal(url);
    return { action: 'deny' };
  });
  contents.on('will-navigate', (event, url) => {
    if (url !== contents.getURL()) {
      event.preventDefault();
      if (/^https?:\/\//.test(url)) void shell.openExternal(url);
    }
  });
});

let smokeTimer: ReturnType<typeof setTimeout> | undefined;
function onRendererReady(): void {
  if (!smokeTest) return;
  clearTimeout(smokeTimer);
  try {
    console.log(`smoke-test: secure core ${checkSecureCore(process.resourcesPath)}`);
  } catch (error) {
    console.error('smoke-test: secure core failed', error);
    app.exit(1);
    return;
  }
  // Windows and macOS: the built-in server is in the package (scripts/bundle-server.mjs).
  if (app.isPackaged && process.platform !== 'linux') {
    const needed = ['main.js', 'package.json', join('web', 'index.html')];
    if (process.platform === 'win32') needed.push(join('vc', 'vcruntime140.dll'));
    const missing = needed.filter((file) => !existsSync(join(serverResources, file)));
    if (missing.length) {
      console.error(`smoke-test: the built-in server is missing ${missing.join(', ')}`);
      app.exit(1);
      return;
    }
    console.log('smoke-test: built-in server bundled');
  }
  console.log('smoke-test: ok');
  app.quit();
}

registerIpc(
  manager,
  store,
  onRendererReady,
  (pageId) => createWindow(pageId),
  () => sync.syncedUser(),
  // While syncing, the server's versions show next to this device's.
  {
    versions: async (docId) => {
      const r = await sync.team({ method: 'GET', path: `docs/${docId}/versions` });
      return 'ok' in r
        ? (
            r.ok as {
              versions: { id: number; createdAt: number; reason: string; authors: string[] }[];
            }
          ).versions
        : [];
    },
    version: async (id) => {
      const r = await sync.team({ method: 'GET', path: `versions/${id}` });
      return 'ok' in r
        ? new Uint8Array(Buffer.from((r.ok as { state: string }).state, 'base64'))
        : null;
    },
  },
);
registerExport({
  manager,
  dbPath,
  filesDir: files.dir,
  createPrintWindow,
  restore: restoreWorkspace,
});
registerImport({
  manager,
  dbPath,
  dataDir,
  onFiles: () => sync.fileAdded(),
  self: () => sync.syncedUser()?.id ?? localUserId(store),
  // The E2E tests stop an import early to see the message.
  timeLimitMs: process.env.WORKSPACE_E2E
    ? Number(process.env.WORKSPACE_IMPORT_TIME_LIMIT_MS) || undefined
    : undefined,
});
registerSyncIpc(sync);
// Settings → Sync: "Set up a server on this computer". In Docker on Linux; built into the app
// on Windows and macOS (unless set up there with Docker before).
const serverDir = join(dataDir, 'server');
const emitServerProgress = (progress: unknown) => {
  for (const window of BrowserWindow.getAllWindows()) {
    if (!window.isDestroyed()) window.webContents.send(IPC.localServerProgress, progress);
  }
};
/** The server program and the web app it serves: in the app's resources, or apps/ in dev. */
const serverResources = app.isPackaged
  ? join(process.resourcesPath, 'server')
  : join(app.getAppPath(), '..', 'server', 'dist');
const localServer =
  serverEngine(
    process.platform,
    (() => {
      try {
        return readFileSync(join(serverDir, '.env'), 'utf8');
      } catch {
        return '';
      }
    })(),
    process.env.WORKSPACE_SERVER_ENGINE,
  ) === 'builtin'
    ? new BuiltinServer({
        dir: serverDir,
        emit: emitServerProgress,
        serverScript: join(serverResources, 'main.js'),
        webDir: app.isPackaged
          ? join(serverResources, 'web')
          : join(app.getAppPath(), '..', 'web', 'dist'),
        runtimeDir: app.isPackaged ? join(serverResources, 'vc') : null,
        spawnServer: forkServer,
        // Chromium's network stack first, so the computer's proxy settings apply; Node's if that
        // can't connect.
        fetch: async (input, init) => {
          const chromium = new AbortController();
          const connecting = setTimeout(() => chromium.abort(), 20_000);
          init?.signal?.addEventListener('abort', () => chromium.abort());
          try {
            const response = await net.fetch(input as string, { ...init, signal: chromium.signal });
            clearTimeout(connecting);
            return response;
          } catch (error) {
            clearTimeout(connecting);
            if (init?.signal?.aborted) throw error;
            return fetch(input, init);
          }
        },
        openAtLogin: (openAtLogin) => {
          if (process.platform !== 'linux') {
            app.setLoginItemSettings({ openAtLogin, args: [HIDDEN_ARG] });
          }
        },
      })
    : new LocalServer({
        dir: serverDir,
        version: app.getVersion(),
        docker: process.env.WORKSPACE_DOCKER,
        owner:
          process.getuid && process.getgid ? `${process.getuid()}:${process.getgid()}` : undefined,
        emit: emitServerProgress,
      });

/** The built-in server's program, in a utility process of the app's own. */
function forkServer(script: string, env: Record<string, string>): ServerChild {
  const child = utilityProcess.fork(script, [], {
    env: { ...process.env, ...env },
    stdio: 'pipe',
    serviceName: 'Workspace server',
  });
  return {
    stop: () => child.postMessage('shutdown'),
    kill: () => void child.kill(),
    onExit: (listener) => void child.on('exit', listener),
    onOutput: (listener) => {
      child.stdout?.on('data', (chunk: Buffer) => listener(chunk.toString()));
      child.stderr?.on('data', (chunk: Buffer) => listener(chunk.toString()));
    },
  };
}
// Its power: on and off by hand, with the computer, the app or a schedule.
const serverAuto = new ServerAutomation({
  store,
  server: localServer,
  onStatus: () => desktop?.refresh(),
});
ipcHandle(IPC.localServerCheck, async () => {
  const info = await localServer.check();
  serverAuto.report(info);
  return info;
});
ipcHandle(IPC.localServerSetup, async () => {
  const result = await localServer.setup();
  // A new server takes the chosen "start with the computer".
  if ('ok' in result) await localServer.setRestartPolicy(serverAuto.get().withComputer);
  void serverAuto.tick();
  return result;
});
ipcHandle(IPC.localServerControl, async (_e, action: unknown) => {
  if (action !== 'start' && action !== 'stop' && action !== 'restart') {
    return { error: 'Unknown action' };
  }
  const result = await localServer.control(action);
  void serverAuto.tick();
  return result;
});
ipcHandle(IPC.localServerAutoGet, () => serverAuto.get());
ipcHandle(IPC.localServerAutoSet, (_e, next: unknown) => serverAuto.set(next));
// Teammates over SSH: the gateway's settings and the router's port mapping (UPnP).
const teammatesSsh = new TeammatesSshControl({ store, server: localServer });
ipcHandle(IPC.localServerSshGet, () => teammatesSsh.get());
ipcHandle(IPC.localServerSshSet, (_e, next: unknown) => teammatesSsh.set(next));
// Through a VPS of yours: set up once with its login (not kept), removed, checked.
ipcHandle(IPC.localServerRelaySet, (_e, setup: unknown) =>
  isRemoteSetup(setup) ? teammatesSsh.setRelay(setup) : { error: 'Invalid request' },
);
ipcHandle(IPC.localServerRelayRemove, () => teammatesSsh.removeRelay());
ipcHandle(IPC.localServerRelayCheck, () => teammatesSsh.checkRelay());
registerPresence(sync);
registerNotifications(sync, store, manager, reminders);
registerUpdates(store);

// A second launch (e.g. the desktop opening a workspace:// link, or `--capture` from a
// shortcut) hands over to us.
app.on('second-instance', (_event, argv) => {
  if (!desktop) return;
  if (argv.includes(CAPTURE_ARG)) {
    desktop.openCapture();
    return;
  }
  const link = argv.find((arg) => arg.toLowerCase().startsWith(`${LINK_SCHEME}://`));
  if (link && openLink(link)) return;
  desktop.showApp();
});

// macOS hands workspace:// links to the running app here, not in a second launch's argv; a link
// that starts the app arrives before it's ready, and is opened once the window is.
let launchLink: string | null = null;
app.on('open-url', (event, url) => {
  event.preventDefault();
  if (!app.isReady()) {
    launchLink = url;
    return;
  }
  if (!openLink(url)) desktop?.showApp();
});

// macOS: clicking the Dock icon with no window showing brings one back.
app.on('activate', () => {
  if (!app.isReady() || restoring) return;
  if (BrowserWindow.getAllWindows().some((window) => window.isVisible())) return;
  if (desktop) desktop.showApp();
  else createWindow();
});

app.whenReady().then(() => {
  // The clipboard and fullscreen for the app's page; embeds get no camera, location and so on.
  limitPermissions(
    session.defaultSession,
    (url) =>
      url.startsWith('file:') || (isDev && url.startsWith(process.env.ELECTRON_RENDERER_URL!)),
  );
  registerFiles(files, store, {
    fetchMissing: (id) => sync.fetchFile(id),
    onImported: () => sync.fileAdded(),
  });
  registerLinkedFiles(store, dataDir);
  // Google Drive is reached through the server's integration now: forget the sign-in an older
  // version kept here (its refresh token and the person's own client).
  for (const key of ['google.account', 'google.client']) store.deleteSetting(key);
  sync.start();
  // Back from sleep: reconnect now rather than at the next backoff step, and check the
  // server's schedule (a window may have opened or closed while asleep).
  powerMonitor.on('resume', () => {
    sync.retryNow();
    void serverAuto.tick();
  });
  if (!smokeTest) serverAuto.start();
  if (!smokeTest && !process.env.WORKSPACE_E2E) void teammatesSsh.start().catch(() => {});
  if (!smokeTest) {
    reminders.check();
    automations.start();
  }
  nativeTheme.themeSource = store.getSetting<ThemeSource>('ui.theme') ?? 'system';
  desktop = new DesktopService({
    store,
    manager,
    mainWindows: appWindows.list,
    createWindow,
    createCaptureWindow,
    openPage: (pageId) => openPage(pageId),
    syncing: () => sync.syncedUser() !== null,
    syncNow: () => void sync.syncNow(),
    syncPaused: () => sync.paused,
    setSyncPaused: (paused) => void (paused ? sync.pause() : sync.resume()),
    server: () => serverAuto.last,
    controlServer: (action) => void localServer.control(action).then(() => serverAuto.tick()),
    lockState: () => ({ on: lock.isOn(), locked: lock.locked }),
    lockNow: () => lock.lock(),
  });
  registerDesktopIpc(desktop);
  registerLockIpc(lock);
  if (!smokeTest) {
    desktop.start();
    lock.start();
  }
  Menu.setApplicationMenu(
    buildMenu(
      () => createWindow(),
      zoom,
      isDev,
      () => void sync.syncNow(),
      () => desktop?.openCapture(),
      () => lock.lock(),
    ),
  );
  // macOS: the Dock icon's menu (right-click) opens a window or quick capture.
  if (process.platform === 'darwin') {
    app.dock?.setMenu(
      Menu.buildFromTemplate([
        { label: 'New Window', click: () => createWindow() },
        { label: 'Quick Capture…', click: () => desktop?.openCapture() },
      ]),
    );
  }
  const lockChanged = () => {
    const item = Menu.getApplicationMenu()?.getMenuItemById('lock');
    if (item) item.enabled = lock.isOn() && !lock.locked;
    desktop?.refresh();
  };
  lock.onChange(lockChanged);
  lockChanged();
  // Handle workspace:// links system-wide (the .deb also registers the MIME type).
  if (app.isPackaged) app.setAsDefaultProtocolClient(LINK_SCHEME);
  const startLink = [...process.argv, launchLink ?? '']
    .map(parsePageUrl)
    .find((link) => link !== null);
  if (!smokeTest && process.argv.includes(CAPTURE_ARG)) {
    // Started for quick capture: only its window (the app then stays in the tray, if it may).
    desktop.openCapture();
  } else if (!smokeTest && process.argv.includes(HIDDEN_ARG) && desktop.tray.active) {
    // Started at login: in the tray, no window.
  } else {
    createWindow(startLink?.pageId);
  }

  if (smokeTest) {
    smokeTimer = setTimeout(() => {
      console.error('smoke-test: timed out waiting for the UI');
      app.exit(1);
    }, 30_000);
  }
});

app.on('window-all-closed', () => {
  if (restoring) return;
  // In the tray, the app keeps running: sync, reminders and automations go on.
  if (desktop?.keepRunning()) return;
  // On macOS an app stays open with no windows (the Dock icon brings one back).
  if (process.platform === 'darwin') return;
  app.quit();
});

// In the E2E tests, each step of quitting is logged: a test that finds the app still running
// after it was closed reports the last ones (the teardown hang, PHASE7.md).
const quitStep = process.env.WORKSPACE_E2E
  ? (step: string) => console.log(`[quit] ${step}`)
  : () => {};
if (process.env.WORKSPACE_E2E) {
  for (const event of ['before-quit', 'window-all-closed', 'quit'] as const) {
    app.on(event as 'quit', () => quitStep(event));
  }
}

// "Stop when Workspace quits": the server stops before the app does (once; then quit again).
// The built-in one always does: it and its database run with the app.
let serverStopped = false;
app.on('before-quit', (event) => {
  if (serverStopped || restoring) return;
  const builtin = localServer instanceof BuiltinServer && localServer.running;
  if (!builtin && !serverAuto.stopsOnQuit()) return;
  event.preventDefault();
  serverStopped = true;
  const stopping =
    localServer instanceof BuiltinServer
      ? Promise.race([localServer.shutdown(), new Promise((r) => setTimeout(r, 30_000))])
      : serverAuto.stopForQuit();
  void stopping.finally(() => app.quit());
});

app.on('will-quit', () => {
  quitStep('will-quit');
  serverAuto.stop();
  teammatesSsh.stop();
  reminders.stop();
  desktop?.stop();
  lock.stop();
  automations.close();
  quitStep('automations closed');
  sync.stop();
  quitStep('sync stopped');
  manager.close();
  quitStep('docs closed');
  store.close();
  quitStep('store closed');
  endIfStuck();
});

/**
 * Everything is closed by now. Chromium has been seen not to end the process after this (the
 * window gone, the main process waiting; in the tests, after a cover image's position was saved
 * and the app quit at once). A process left like that would keep the app from starting again
 * (one instance at a time), so a watchdog ends it. It runs on a thread of its own: the main
 * thread's timers no longer run once quitting has begun. A normal exit takes it along.
 */
function endIfStuck(): void {
  const ms = 4000;
  const watchdog = new Worker(
    `const { writeSync } = require('node:fs');
    setTimeout(() => {
      writeSync(2, "Workspace didn't exit ${ms / 1000} s after quitting; ending it.\\n");
      process.kill(process.pid, 'SIGKILL');
    }, ${ms});`,
    { eval: true },
  );
  watchdog.unref();
}
