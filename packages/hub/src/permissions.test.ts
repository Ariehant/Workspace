import { describe, expect, it } from 'vitest';
import { allowPermission, limitPermissions } from './permissions';

describe('Electron permissions', () => {
  it("gives the app's page the clipboard and fullscreen, and embeds less", () => {
    expect(allowPermission('clipboard-read', true)).toBe(true);
    expect(allowPermission('clipboard-read', false)).toBe(false);
    expect(allowPermission('fullscreen', false)).toBe(true);
    for (const permission of ['media', 'geolocation', 'notifications', 'midiSysex', 'hid']) {
      expect(allowPermission(permission, true)).toBe(false);
      expect(allowPermission(permission, false)).toBe(false);
    }
  });

  it("governs the app's own windows only", () => {
    let request: Parameters<
      Parameters<typeof limitPermissions>[0]['setPermissionRequestHandler']
    >[0];
    let check: Parameters<Parameters<typeof limitPermissions>[0]['setPermissionCheckHandler']>[0];
    limitPermissions(
      {
        setPermissionRequestHandler: (h) => (request = h),
        setPermissionCheckHandler: (h) => (check = h),
      },
      (url) => url.startsWith('file:'),
    );
    const app = { getURL: () => 'file:///app/index.html' };
    const picker = { getURL: () => 'http://127.0.0.1:4000/picker/x' };
    const answers: boolean[] = [];
    request!(app, 'media', (granted) => answers.push(granted), { isMainFrame: false });
    request!(app, 'fullscreen', (granted) => answers.push(granted), { isMainFrame: false });
    request!(picker, 'storage-access', (granted) => answers.push(granted), { isMainFrame: true });
    expect(answers).toEqual([false, true, true]);
    expect(check!(app, 'geolocation', 'file:///', { isMainFrame: true })).toBe(false);
    expect(check!(app, 'clipboard-sanitized-write', 'file:///', { isMainFrame: true })).toBe(true);
  });
});
