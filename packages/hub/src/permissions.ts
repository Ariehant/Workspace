/**
 * What the Electron apps' windows may use (Electron grants every permission unless a handler
 * says otherwise). The app's own page gets the clipboard and fullscreen, which it uses; the
 * frames inside it (embedded videos, sites, PDFs) get fullscreen and copying to the clipboard,
 * nothing else: no camera, microphone, location, notifications, MIDI, USB and so on.
 */
const OWN_PAGE = new Set(['clipboard-read', 'clipboard-sanitized-write', 'fullscreen']);
const FRAMES = new Set(['clipboard-sanitized-write', 'fullscreen']);

export function allowPermission(permission: string, mainFrame: boolean): boolean {
  return (mainFrame ? OWN_PAGE : FRAMES).has(permission);
}

/** Electron's session, as far as permissions go (no electron import here). */
interface PermissionSession {
  setPermissionRequestHandler(
    handler: (
      contents: { getURL(): string },
      permission: string,
      callback: (granted: boolean) => void,
      details: { isMainFrame: boolean },
    ) => void,
  ): void;
  setPermissionCheckHandler(
    handler: (
      contents: { getURL(): string } | null,
      permission: string,
      origin: string,
      details: { isMainFrame: boolean },
    ) => boolean,
  ): void;
}

/**
 * Applies `allowPermission` to the windows showing the app's own page (`ownPage(url)`). Other
 * windows (Google's Picker, on a page of its own) keep Electron's behaviour.
 */
export function limitPermissions(session: PermissionSession, ownPage: (url: string) => boolean) {
  const governed = (contents: { getURL(): string } | null) => {
    const url = contents?.getURL() ?? '';
    return url === '' || ownPage(url);
  };
  session.setPermissionRequestHandler((contents, permission, callback, details) =>
    callback(governed(contents) ? allowPermission(permission, details.isMainFrame) : true),
  );
  session.setPermissionCheckHandler((contents, permission, _origin, details) =>
    governed(contents) ? allowPermission(permission, details.isMainFrame) : true,
  );
}
