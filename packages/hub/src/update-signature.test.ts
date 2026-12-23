import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import {
  checkUpdate,
  DEB_SIGNATURE_FIELD,
  installKind,
  macDownloadUrl,
  macSignedForUpdates,
  publicKeyFrom,
  SIGNATURE_FIELD,
  signedInstalls,
  updateMessage,
  updatePlatform,
} from './update-signature';

const dir = mkdtempSync(join(tmpdir(), 'update-signature-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const pair = () => {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const base64 = publicKey.export({ format: 'der', type: 'spki' }).toString('base64');
  return { privateKey, key: publicKeyFrom(base64) };
};
const { privateKey, key } = pair();

/** A downloaded update file, and the feed's signature for it. */
function update(content: string, version = '1.0.1', app: 'desktop' | 'calendar' = 'desktop') {
  const downloadedFile = join(dir, `${Math.random()}.AppImage`);
  writeFileSync(downloadedFile, content);
  const sha512 = createHash('sha512').update(content).digest('base64');
  const signature = sign(null, updateMessage(app, 'linux', version, sha512), privateKey);
  return { version, downloadedFile, [SIGNATURE_FIELD]: signature.toString('base64') };
}

describe('signed updates', () => {
  it('accepts an update signed for this app, platform, version and file', async () => {
    expect(await checkUpdate(key, 'desktop', 'linux', update('new app'))).toBeNull();
  });

  it('refuses anything else', async () => {
    const good = update('new app');
    const cases = [
      { ...good, [SIGNATURE_FIELD]: undefined },
      { ...good, [SIGNATURE_FIELD]: 'bm90IGEgc2lnbmF0dXJl' },
      // An older signed release, presented as a newer version.
      { ...good, version: '9.9.9' },
      // Another file than the one signed.
      { ...good, downloadedFile: update('something else').downloadedFile },
    ];
    for (const c of cases) expect(await checkUpdate(key, 'desktop', 'linux', c)).not.toBeNull();
    expect(await checkUpdate(key, 'calendar', 'linux', good)).not.toBeNull();
    expect(await checkUpdate(key, 'desktop', 'win32', good)).not.toBeNull();
    // Signed with another key; and a build without one.
    expect(await checkUpdate(pair().key, 'desktop', 'linux', good)).not.toBeNull();
    expect(await checkUpdate(null, 'desktop', 'linux', good)).toMatch(/no key/);
  });

  it('checks a .deb against its own signature, not the AppImage’s', async () => {
    const content = 'new deb';
    const downloadedFile = join(dir, `${Math.random()}.deb`);
    writeFileSync(downloadedFile, content);
    const sha512 = createHash('sha512').update(content).digest('base64');
    const signed = (platform: string) =>
      sign(null, updateMessage('desktop', platform, '1.0.1', sha512), privateKey).toString(
        'base64',
      );
    const deb = { version: '1.0.1', downloadedFile, [DEB_SIGNATURE_FIELD]: signed('linux-deb') };
    expect(await checkUpdate(key, 'desktop', 'linux-deb', deb)).toBeNull();
    // The AppImage's field, or a signature made for another platform, doesn't do.
    const asAppImage = { version: '1.0.1', downloadedFile, [SIGNATURE_FIELD]: signed('linux') };
    expect(await checkUpdate(key, 'desktop', 'linux-deb', asAppImage)).toMatch(/not signed/);
    const wrong = { ...deb, [DEB_SIGNATURE_FIELD]: signed('linux') };
    expect(await checkUpdate(key, 'desktop', 'linux-deb', wrong)).toMatch(/not signed by/);
    expect(await checkUpdate(key, 'desktop', 'linux', deb)).toMatch(/not signed/);
  });

  it('knows how this copy was installed', () => {
    expect(installKind('win32', {}, null, true)).toBe('nsis');
    expect(installKind('win32', {}, null, false)).toBeNull();
    expect(installKind('linux', { APPIMAGE: '/x.AppImage' }, 'deb', true)).toBe('appimage');
    expect(installKind('linux', {}, 'deb\n', true)).toBe('deb');
    // Snap and Flatpak, though built from the same files: their stores update them.
    expect(installKind('linux', { SNAP: '/snap/x' }, 'deb', true)).toBeNull();
    expect(installKind('linux', { FLATPAK_ID: 'io.x' }, 'deb', true)).toBeNull();
    expect(installKind('linux', {}, null, true)).toBeNull();
    expect(installKind('linux', {}, 'deb', false)).toBeNull();
    expect(installKind('darwin', {}, null, true)).toBe('mac');
    expect(installKind('darwin', {}, null, false)).toBeNull();
    expect(updatePlatform('deb', 'linux')).toBe('linux-deb');
    expect(updatePlatform('mac', 'darwin')).toBe('darwin');
    expect(updatePlatform('appimage', 'linux')).toBe('linux');
    expect(updatePlatform('nsis', 'win32')).toBe('win32');
  });

  it('tells a Developer ID build (updates itself) from an ad hoc one (offers the .dmg)', () => {
    const adhoc =
      'Executable=/Applications/Workspace.app/Contents/MacOS/Workspace\nIdentifier=io.github.ariehant.workspace\nFormat=app bundle with Mach-O universal (x86_64 arm64)\nSignature=adhoc\nTeamIdentifier=not set\n';
    const signed =
      'Identifier=io.github.ariehant.workspace\nAuthority=Developer ID Application: Someone (ABCDE12345)\nAuthority=Developer ID Certification Authority\nAuthority=Apple Root CA\nTeamIdentifier=ABCDE12345\n';
    expect(macSignedForUpdates(adhoc)).toBe(false);
    expect(macSignedForUpdates(signed)).toBe(true);
    expect(macSignedForUpdates('code object is not signed at all')).toBe(false);
  });

  it('finds the .dmg in a Mac feed', () => {
    const feed = 'https://github.com/Ariehant/Workspace/releases/download/updates';
    expect(
      macDownloadUrl(
        [{ url: 'Workspace-1.1.0-mac-universal.zip' }, { url: 'Workspace-1.1.0-universal.dmg' }],
        feed,
      ),
    ).toBe(`${feed}/Workspace-1.1.0-universal.dmg`);
    expect(macDownloadUrl([{ url: 'Workspace-1.1.0-mac-universal.zip' }], feed)).toBeNull();
    expect(macDownloadUrl([{ url: 'https://example.org/W.dmg' }], feed)).toBe(
      'https://example.org/W.dmg',
    );
  });

  it('reads only Ed25519 public keys', () => {
    expect(publicKeyFrom('')).toBeNull();
    const rsa = generateKeyPairSync('rsa', { modulusLength: 1024 }).publicKey;
    const der = rsa.export({ format: 'der', type: 'spki' }).toString('base64');
    expect(() => publicKeyFrom(der)).toThrow(/Ed25519/);
  });

  it('lets the updater install only a checked download', async () => {
    const installed: string[] = [];
    const updater = { install: () => (installed.push('installed'), true) };
    const installs = signedInstalls(updater, key, 'desktop', 'linux');
    expect(updater.install()).toBe(false);

    const bad = { ...update('new app'), version: '2.0.0' };
    expect(await installs.check(bad)).not.toBeNull();
    expect(updater.install()).toBe(false);

    const good = update('new app');
    const first = installs.check(good);
    expect(installs.check(good)).toBe(first);
    expect(await first).toBeNull();
    expect(updater.install()).toBe(true);

    // A new download is on its way: closed again until that one is checked.
    installs.refuse();
    expect(updater.install()).toBe(false);
    expect(installed).toEqual(['installed']);
  });

  it("doesn't open for a check that was overtaken", async () => {
    const updater = { install: () => true };
    const installs = signedInstalls(updater, key, 'desktop', 'linux');
    const pending = installs.check(update('new app'));
    installs.refuse();
    expect(await pending).toBeNull();
    expect(updater.install()).toBe(false);
  });
});
