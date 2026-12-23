/**
 * Updates (the Windows installer, the AppImage, the .deb and the Mac app), from the project's GitHub releases
 * through the feed in update-channel.ts (electron-updater): a new version downloads in the
 * background, Settings and the tray say so, and it's installed on restart, or when the calendar
 * next quits. The .deb is installed with the person's password (pkexec, then dpkg), so only on
 * Restart to update, never on quit. The Snap and the Flatpak update through their stores. An
 * unsigned Mac build only says a new version is out (Download opens its .dmg).
 * `CALENDAR_UPDATE_URL` points it at another feed (tests). Only updates signed with the
 * project's key are installed (update-signature.ts in the hub package); a build without the key
 * doesn't update itself.
 */
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  installKind,
  macDownloadUrl,
  macSignedForUpdates,
  publicKeyFrom,
  signedInstalls,
  updatePlatform,
  type InstallKind,
} from '@workspace/hub/update-signature';
import { app, BrowserWindow, ipcMain, shell } from 'electron';
import electronUpdater from 'electron-updater';
import { IPC, type UpdateState } from '../shared/ipc';
import { UPDATE_FEED, updateChannel } from './update-channel';

const { AppImageUpdater, DebUpdater, MacUpdater, NsisUpdater } = electronUpdater;

/** How this copy was installed (`resources/package-type` says `deb` in the .deb). */
function thisInstall(): InstallKind | null {
  let packageType: string | null = null;
  try {
    packageType = readFileSync(join(process.resourcesPath, 'package-type'), 'utf8');
  } catch {
    // not a .deb
  }
  return installKind(process.platform, process.env, packageType, app.isPackaged);
}

let chosen: InstanceType<
  typeof DebUpdater | typeof AppImageUpdater | typeof NsisUpdater | typeof MacUpdater
> | null = null;
/** The updater for this install, chosen here rather than guessed from the files around it. */
function updater() {
  const kind = thisInstall();
  chosen ??=
    kind === 'deb'
      ? new DebUpdater()
      : kind === 'appimage'
        ? new AppImageUpdater()
        : kind === 'mac'
          ? new MacUpdater()
          : new NsisUpdater();
  return chosen;
}

let signedMac: boolean | null = null;
/**
 * An unsigned (ad hoc) Mac build can't swap itself: it says a new version is out, and the
 * person installs its .dmg. One signed with a Developer ID updates itself from the .zip.
 */
function manual(): boolean {
  if (thisInstall() !== 'mac') return false;
  if (signedMac === null) {
    const bundle = join(process.execPath, '..', '..', '..');
    const result = spawnSync('/usr/bin/codesign', ['-dv', '--verbose=2', bundle], {
      encoding: 'utf8',
      timeout: 10_000,
    });
    signedMac = macSignedForUpdates(`${result.stdout ?? ''}${result.stderr ?? ''}`);
  }
  return !signedMac;
}

const feedUrl = () => process.env.CALENDAR_UPDATE_URL || UPDATE_FEED;

/** pkexec's password dialog was dismissed (126) or the person isn't allowed (127). */
const noPassword = (error: Error) => /pkexec|exit code 12[67]|status 12[67]/i.test(error.message);

/** The feed has no file for this channel (yet): electron-updater's code for a 404. */
const noFeed = (error: unknown) =>
  (error as { code?: string } | null)?.code === 'ERR_UPDATER_CHANNEL_FILE_NOT_FOUND';

/** Look for an update this long after starting, then this often. */
const FIRST_CHECK_MS = 30_000;
const CHECK_EVERY_MS = 6 * 60 * 60 * 1000;

export interface UpdatesOptions {
  /** The Settings switch: look and download on their own. */
  auto: () => boolean;
  log: (level: 'info' | 'warn' | 'error', message: string) => void;
  /** The state changed (the tray shows "Restart to update"). */
  onChange?: (state: UpdateState) => void;
  /** Quit to install: the app's own quit, so it closes the cache first. */
  quitAndInstall?: () => void;
}

/** The project's update key (UPDATE_PUBLIC_KEY at build time); none in builds without it. */
const updateKey = () =>
  publicKeyFrom(typeof __UPDATE_PUBLIC_KEY__ === 'string' ? __UPDATE_PUBLIC_KEY__ : '');

/**
 * Whether this copy can update itself: the installed Windows app, an AppImage or the .deb,
 * built with the key to check updates with.
 */
export function canUpdate(feed = process.env.CALENDAR_UPDATE_URL): boolean {
  const installed = thisInstall() !== null;
  return installed && (app.isPackaged || !!feed) && updateKey() !== null;
}

/** Set up the updater; installs wait for the downloaded update's signature to check out. */
function configure() {
  const autoUpdater = updater();
  autoUpdater.setFeedURL({ provider: 'generic', url: feedUrl() });
  // Release candidates follow calendar-rc, releases calendar. Setting a channel allows
  // downgrades; never go back to an older version.
  autoUpdater.channel = updateChannel(app.getVersion());
  autoUpdater.allowDowngrade = false;
  autoUpdater.logger = null;
  autoUpdater.autoDownload = !manual();
  // The .deb asks for a password to install: only when the person chooses to.
  autoUpdater.autoInstallOnAppQuit = thisInstall() !== 'deb' && !manual();
  return signedInstalls(autoUpdater, updateKey(), 'calendar', updatePlatform(thisInstall()));
}

export class Updates {
  private state: UpdateState;
  private timers: NodeJS.Timeout[] = [];

  constructor(private readonly options: UpdatesOptions) {
    const supported = canUpdate();
    this.state = {
      supported,
      asksPassword: thisInstall() === 'deb',
      current: app.getVersion(),
      status: 'idle',
      version: null,
      progress: null,
      error: null,
      download: null,
    };
    ipcMain.handle(IPC.updatesGet, () => this.state);
    ipcMain.handle(IPC.updatesCheck, () => this.check());
    ipcMain.handle(IPC.updatesInstall, () => this.install());
    if (!supported) return;

    const installs = configure();
    updater().on('checking-for-update', () => this.set({ status: 'checking', error: null }));
    updater().on('update-not-available', () => this.set({ status: 'none' }));
    updater().on('update-available', (info) => {
      if (manual()) {
        const download = macDownloadUrl(info.files, feedUrl());
        options.log('info', `update ${info.version} available to download`);
        this.set(
          download
            ? { status: 'available', version: info.version, download }
            : {
                status: 'error',
                error: `Version ${info.version} is out, but its .dmg isn't listed.`,
              },
        );
        return;
      }
      installs.refuse();
      this.set({ status: 'downloading', version: info.version, progress: 0 });
    });
    updater().on('download-progress', (p) => this.set({ progress: Math.round(p.percent) }));
    updater().on('update-downloaded', (info) => {
      void installs.check(info).then((problem) => {
        if (problem) {
          options.log('warn', `update ${info.version} refused: ${problem}`);
          this.set({ status: 'error', error: `Update ${info.version} not installed: ${problem}.` });
          return;
        }
        options.log('info', `update ${info.version} downloaded`);
        this.set({ status: 'ready', version: info.version, progress: 100 });
      });
    });
    updater().on('error', (error) => {
      // No feed for this channel yet (before the first release of its kind): nothing to update to.
      if (noFeed(error)) return this.set({ status: 'none', error: null });
      options.log('warn', `update: ${error.message}`);
      // Installing the .deb didn't happen (no password): it's still downloaded, try again.
      if (this.state.status === 'ready' && thisInstall() === 'deb') {
        return this.set({
          error: noPassword(error)
            ? 'The update needs your password to install. Nothing was changed.'
            : `The update wasn’t installed: ${error.message}`,
        });
      }
      this.set({ status: 'error', error: error.message });
    });
    const scheduled = () => {
      if (options.auto()) this.check();
    };
    this.timers.push(
      setTimeout(scheduled, Number(process.env.CALENDAR_UPDATE_FIRST_CHECK_MS) || FIRST_CHECK_MS),
      setInterval(scheduled, CHECK_EVERY_MS),
    );
    for (const timer of this.timers) timer.unref();
  }

  get current(): UpdateState {
    return this.state;
  }

  private set(change: Partial<UpdateState>) {
    this.state = { ...this.state, ...change };
    for (const window of BrowserWindow.getAllWindows()) {
      if (!window.isDestroyed()) window.webContents.send(IPC.updatesChanged, this.state);
    }
    this.options.onChange?.(this.state);
  }

  /** Look now (Settings' "Check now", or on schedule); what's found downloads. */
  check(): UpdateState {
    if (!this.state.supported) return this.state;
    if (this.state.status === 'checking' || this.state.status === 'downloading') return this.state;
    if (this.state.status === 'ready') return this.state;
    updater()
      .checkForUpdates()
      ?.catch((error: unknown) =>
        noFeed(error)
          ? this.set({ status: 'none', error: null })
          : this.set({ status: 'error', error: String(error) }),
      );
    return this.state;
  }

  /** Restart into the downloaded version. */
  install() {
    if (this.state.status === 'available' && this.state.download) {
      void shell.openExternal(this.state.download);
      return;
    }
    if (this.state.status !== 'ready') return;
    this.options.log('info', `installing update ${this.state.version}`);
    this.set({ error: null });
    if (this.options.quitAndInstall) this.options.quitAndInstall();
    else updater().quitAndInstall();
  }

  /** Quit into the downloaded version now (the app has closed what it needs to). */
  static quitAndInstall() {
    updater().quitAndInstall();
  }

  stop() {
    for (const timer of this.timers) clearTimeout(timer);
  }
}

/**
 * `--update-check` (the release tests): look now, and if there's a newer version, download it
 * and install it at once; print the outcome and exit.
 */
export function runUpdateCheck(): void {
  if (!canUpdate()) {
    console.error('update-check: this copy does not update itself');
    app.exit(1);
    return;
  }
  const installs = configure();
  // An unsigned Mac build only finds it (the person installs the .dmg).
  updater().on('update-available', (info) => {
    if (!manual()) return;
    console.log(`update-check: available ${info.version}`);
    app.exit(0);
  });
  updater().on('update-not-available', () => {
    console.log('update-check: none');
    app.exit(0);
  });
  updater().on('update-downloaded', (info) => {
    void installs.check(info).then((problem) => {
      if (problem) {
        console.error(`update-check: refused ${info.version}: ${problem}`);
        app.exit(1);
        return;
      }
      console.log(`update-check: downloaded ${info.version}`);
      updater().quitAndInstall(true, false);
    });
  });
  updater().on('error', (error) => {
    console.error(`update-check: ${error.message}`);
    app.exit(1);
  });
  void updater().checkForUpdates();
}
