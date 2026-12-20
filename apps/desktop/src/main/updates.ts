import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  installKind,
  publicKeyFrom,
  signedInstalls,
  updatePlatform,
  type InstallKind,
} from '@workspace/hub/update-signature';
import type { SqliteStore } from '@workspace/storage-local';
import { BrowserWindow, app } from 'electron';
import { ipcHandle, ipcOn } from './ipc-guard';
import electronUpdater from 'electron-updater';
import { IPC, type UpdateState } from '../shared/ipc';
import { UPDATE_FEED, updateChannel } from './update-channel';

const { AppImageUpdater, DebUpdater, NsisUpdater } = electronUpdater;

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

/** The updater for that install, chosen here rather than guessed from the files around it. */
function updaterFor(kind: InstallKind) {
  if (kind === 'deb') return new DebUpdater();
  if (kind === 'appimage') return new AppImageUpdater();
  return new NsisUpdater();
}

/** pkexec's password dialog was dismissed (126) or the person isn't allowed (127). */
const noPassword = (error: Error) => /pkexec|exit code 12[67]|status 12[67]/i.test(error.message);

/** The feed has no file for this channel (yet): electron-updater's code for a 404. */
const noFeed = (error: unknown) =>
  (error as { code?: string } | null)?.code === 'ERR_UPDATER_CHANNEL_FILE_NOT_FOUND';

/** Look for an update at start (after a short wait) and then this often. */
const FIRST_CHECK_MS = 15_000;
const CHECK_EVERY_MS = 6 * 60 * 60 * 1000;
const AUTO_SETTING = 'updates.auto';

/** The project's update key (UPDATE_PUBLIC_KEY at build time); none in builds without it. */
const updateKey = () =>
  publicKeyFrom(typeof __UPDATE_PUBLIC_KEY__ === 'string' ? __UPDATE_PUBLIC_KEY__ : '');

/**
 * Updates for the Windows installer, the AppImage and the .deb, from the project's GitHub
 * releases (electron-updater, through the feed in update-channel.ts): it downloads a new release
 * in the background, says so, and swaps it in on restart. The .deb is installed with the
 * person's password (pkexec, then dpkg), so only when they choose Restart to update, never on
 * quit. The Snap and the Flatpak update through their stores, so there this does nothing.
 * `WORKSPACE_UPDATE_URL` points it at another feed (tests). Only updates signed with the
 * project's key are installed (update-signature.ts in the hub package; the .deb has its own
 * signature); a build without the key doesn't update itself.
 */
export function registerUpdates(store: SqliteStore): void {
  const feed = process.env.WORKSPACE_UPDATE_URL;
  const kind = thisInstall();
  const key = updateKey();
  const supported = kind !== null && (app.isPackaged || Boolean(feed)) && key !== null;
  const updater = supported && kind ? updaterFor(kind) : null;
  let state: UpdateState = {
    supported,
    asksPassword: kind === 'deb',
    current: app.getVersion(),
    auto: store.getSetting<boolean>(AUTO_SETTING) ?? true,
    status: 'idle',
    version: null,
    progress: null,
    error: null,
  };
  const set = (change: Partial<UpdateState>) => {
    state = { ...state, ...change };
    for (const window of BrowserWindow.getAllWindows()) {
      if (!window.isDestroyed()) window.webContents.send(IPC.updateChanged, state);
    }
  };
  const check = () => {
    if (!updater || state.status === 'checking' || state.status === 'downloading') return;
    updater
      .checkForUpdates()
      ?.catch((error: unknown) =>
        noFeed(error)
          ? set({ status: 'none', error: null })
          : set({ status: 'error', error: String(error) }),
      );
  };

  ipcHandle(IPC.updateGet, () => state);
  ipcOn(IPC.updateCheck, () => check());
  ipcOn(IPC.updateInstall, () => {
    if (state.status !== 'ready') return;
    set({ error: null });
    updater?.quitAndInstall();
  });
  ipcOn(IPC.updateSetAuto, (_event, on: unknown) => {
    if (typeof on !== 'boolean') return;
    store.setSetting(AUTO_SETTING, on);
    set({ auto: on });
  });

  if (!supported) {
    if (process.argv.includes('--update-check')) {
      console.error('update-check: this copy does not update itself');
      app.exit(1);
    }
    return;
  }
  const autoUpdater = updater!;
  autoUpdater.setFeedURL({ provider: 'generic', url: feed || UPDATE_FEED });
  // Release candidates follow `rc`, releases `latest`. Setting a channel allows downgrades;
  // never go back to an older version.
  autoUpdater.channel = updateChannel(app.getVersion());
  autoUpdater.allowDowngrade = false;
  autoUpdater.logger = null;
  // Without automatic updates, a check (from About) still downloads what it finds.
  autoUpdater.autoDownload = true;
  // The .deb asks for a password to install: only when the person chooses to.
  autoUpdater.autoInstallOnAppQuit = kind !== 'deb';
  const installs = signedInstalls(autoUpdater, key, 'desktop', updatePlatform(kind));
  autoUpdater.on('checking-for-update', () => set({ status: 'checking', error: null }));
  autoUpdater.on('update-not-available', () => set({ status: 'none' }));
  autoUpdater.on('update-available', (info) => {
    installs.refuse();
    set({ status: 'downloading', version: info.version, progress: 0 });
  });
  autoUpdater.on('download-progress', (p) => set({ progress: Math.round(p.percent) }));
  autoUpdater.on('update-downloaded', (info) => {
    // Not installable until its signature checks out (--update-check below waits for it too).
    void installs
      .check(info)
      .then((problem) =>
        problem
          ? set({ status: 'error', error: `Update ${info.version} not installed: ${problem}.` })
          : set({ status: 'ready', version: info.version, progress: 100 }),
      );
  });
  autoUpdater.on('error', (error) => {
    // No feed for this channel yet (before the first release of its kind): nothing to update to.
    if (noFeed(error)) set({ status: 'none', error: null });
    // Installing the .deb didn't happen (no password): it's still downloaded, try again.
    else if (state.status === 'ready' && kind === 'deb') {
      set({
        error: noPassword(error)
          ? 'The update needs your password to install. Nothing was changed.'
          : `The update wasn’t installed: ${error.message}`,
      });
    } else set({ status: 'error', error: error.message });
  });

  // `--update-check` (the release tests): check now, install what's found on quit, and
  // exit; the outcome is printed.
  if (process.argv.includes('--update-check')) {
    autoUpdater.on('update-not-available', () => {
      console.log('update-check: none');
      app.exit(0);
    });
    autoUpdater.on('update-downloaded', (info) => {
      void installs.check(info).then((problem) => {
        if (problem) {
          console.error(`update-check: refused ${info.version}: ${problem}`);
          app.exit(1);
          return;
        }
        console.log(`update-check: downloaded ${info.version}`);
        autoUpdater.quitAndInstall(true, false);
      });
    });
    autoUpdater.on('error', (error) => {
      console.error(`update-check: ${error.message}`);
      app.exit(1);
    });
    void app.whenReady().then(check);
    return;
  }

  const scheduled = () => {
    if (state.auto) check();
  };
  setTimeout(scheduled, Number(process.env.WORKSPACE_UPDATE_FIRST_CHECK_MS) || FIRST_CHECK_MS);
  setInterval(scheduled, CHECK_EVERY_MS).unref();
}
