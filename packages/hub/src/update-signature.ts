/**
 * Signed updates. The Release workflow signs each update feed file (`latest.yml`,
 * `calendar-linux.yml`, ...) with the project's Ed25519 key (the UPDATE_SIGNING_KEY secret),
 * and each app's build carries the matching public key. An app installs a downloaded update
 * only when the feed's signature covers that app, this platform, the version and the
 * downloaded file's SHA-512: someone who can change the feed or the release's files, but
 * doesn't have the key, can't get an app to install anything, nor an older signed version
 * presented as a newer one.
 *
 * Plain Node (no imports beyond node:), so scripts/update-sign.mjs can use it too.
 */
import { createHash, createPublicKey, verify, type KeyObject } from 'node:crypto';
import { createReadStream } from 'node:fs';

/** The feed field that holds the signature (of the feed's main file: AppImage, installer). */
export const SIGNATURE_FIELD = 'workspaceSignature';
/**
 * The .deb's: the Linux feed lists it next to the AppImage, with its own SHA-512, so it has its
 * own signature, for the platform `linux-deb`.
 */
export const DEB_SIGNATURE_FIELD = 'workspaceSignatureDeb';

/** The field holding the signature for a platform (`win32`, `linux`, `linux-deb`). */
export const signatureField = (
  platform: string,
): typeof SIGNATURE_FIELD | typeof DEB_SIGNATURE_FIELD =>
  platform === 'linux-deb' ? DEB_SIGNATURE_FIELD : SIGNATURE_FIELD;

/** How this copy is installed, as far as updating itself goes (null: it doesn't). */
export type InstallKind = 'nsis' | 'appimage' | 'deb' | 'mac';

/**
 * The installer that put this copy here: the Windows installer, an AppImage, or the .deb
 * (electron-builder leaves `resources/package-type` saying `deb` in it). A Snap or a Flatpak
 * updates through its store, even if built from the same files. On macOS, the app (see
 * `macSignedForUpdates` for whether it can swap itself, or only offer the download).
 */
export function installKind(
  platform: string,
  env: Record<string, string | undefined>,
  packageType: string | null,
  packaged: boolean,
): InstallKind | null {
  if (platform === 'win32') return packaged ? 'nsis' : null;
  if (platform === 'darwin') return packaged ? 'mac' : null;
  if (platform !== 'linux') return null;
  if (env.APPIMAGE) return 'appimage';
  if (env.SNAP || env.FLATPAK_ID) return null;
  return packaged && packageType?.trim() === 'deb' ? 'deb' : null;
}

/** The platform an install kind's updates are signed for. */
export const updatePlatform = (kind: InstallKind | null, platform: string = process.platform) =>
  kind === 'deb' ? 'linux-deb' : platform;

/**
 * Whether a Mac app can update itself in place: macOS (Squirrel) swaps in a new version only
 * when both are signed with a Developer ID. `codesign -dv`'s report for an unsigned build says
 * `Signature=adhoc`; such a build offers the new .dmg to download instead.
 */
export const macSignedForUpdates = (codesignReport: string): boolean =>
  /^Authority=Developer ID Application:/m.test(codesignReport) &&
  !/^Signature=adhoc$/m.test(codesignReport);

/** The .dmg a Mac update feed lists (its `files`), as a full address; null if it lists none. */
export function macDownloadUrl(files: readonly { url: string }[], feed: string): string | null {
  const dmg = files.find((file) => file.url.toLowerCase().endsWith('.dmg'));
  if (!dmg) return null;
  return new URL(dmg.url, feed.endsWith('/') ? feed : `${feed}/`).toString();
}

export type UpdateApp = 'desktop' | 'calendar';

/** What's signed: one line each, so no field can run into another. */
export function updateMessage(
  app: UpdateApp,
  platform: string,
  version: string,
  sha512: string,
): Buffer {
  for (const part of [platform, version, sha512]) {
    if (!part || /\s/.test(part)) throw new Error(`Not a valid update field: "${part}"`);
  }
  return Buffer.from(`workspace-update-v1\n${app}\n${platform}\n${version}\n${sha512}\n`);
}

/** The public key as the build carries it: base64 of the DER (SPKI) form. */
export function publicKeyFrom(base64: string): KeyObject | null {
  if (!base64.trim()) return null;
  const key = createPublicKey({
    key: Buffer.from(base64.trim(), 'base64'),
    format: 'der',
    type: 'spki',
  });
  if (key.asymmetricKeyType !== 'ed25519') throw new Error('The update key is not an Ed25519 key');
  return key;
}

/** A file's SHA-512, base64 (as electron-builder writes it in the feed). */
export function sha512Of(path: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha512');
    createReadStream(path)
      .on('data', (chunk) => hash.update(chunk))
      .on('error', reject)
      .on('end', () => resolve(hash.digest('base64')));
  });
}

export interface DownloadedUpdate {
  version: string;
  downloadedFile: string;
  [SIGNATURE_FIELD]?: unknown;
  [DEB_SIGNATURE_FIELD]?: unknown;
}

/**
 * Whether a downloaded update may be installed: null if so, else why not. Hashes the file
 * itself rather than trusting the feed's hash.
 */
export async function checkUpdate(
  key: KeyObject | null,
  app: UpdateApp,
  platform: string,
  update: DownloadedUpdate,
): Promise<string | null> {
  if (!key) return 'this build has no key to check updates with';
  const signature = update[signatureField(platform)];
  if (typeof signature !== 'string' || !signature) return 'the update is not signed';
  try {
    const message = updateMessage(
      app,
      platform,
      update.version,
      await sha512Of(update.downloadedFile),
    );
    return verify(null, message, key, Buffer.from(signature, 'base64'))
      ? null
      : 'the update is not signed by the project';
  } catch (error) {
    return `the update's signature can't be checked (${(error as Error).message})`;
  }
}

/** electron-updater's updater (AppImage, .deb, Windows), as far as installing goes. */
interface Installer {
  install(isSilent?: boolean, isForceRunAfter?: boolean): boolean;
}

/**
 * Closes the one way electron-updater installs (on quit, and through quitAndInstall) until a
 * downloaded update's signature has been checked: `check` checks it (once per download, however
 * many listeners ask) and opens the way if it's good; `refuse` closes it again (a new download is
 * on its way).
 */
export function signedInstalls(
  updater: object,
  key: KeyObject | null,
  app: UpdateApp,
  platform: string = process.platform,
): { check(update: DownloadedUpdate): Promise<string | null>; refuse(): void } {
  // Both install through BaseUpdater.install (electron-updater's types only show AppUpdater).
  const installer = updater as Partial<Installer>;
  if (typeof installer.install !== 'function') {
    throw new Error('This updater has no install step to check signatures before');
  }
  const install = installer.install.bind(installer);
  let allowed = false;
  let checking: { id: string; result: Promise<string | null> } | null = null;
  installer.install = (isSilent, isForceRunAfter) =>
    allowed ? install(isSilent, isForceRunAfter) : false;
  return {
    check(update) {
      const id = `${update.version}\n${update.downloadedFile}`;
      if (checking?.id === id) return checking.result;
      allowed = false;
      const result = checkUpdate(key, app, platform, update).then((problem) => {
        // Still the latest download (not refused, nor replaced, meanwhile).
        if (!problem && checking?.id === id) allowed = true;
        return problem;
      });
      checking = { id, result };
      return result;
    },
    refuse() {
      allowed = false;
      checking = null;
    },
  };
}
