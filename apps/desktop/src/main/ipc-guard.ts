/**
 * Every IPC channel answers the app's own pages only: the frame that sent it must be a top
 * frame showing the app (its `renderer/` files, or the dev server while developing), never
 * an embed, a page a window was navigated to, or anything else. Use `ipcHandle` and `ipcOn`
 * instead of `ipcMain.handle` and `ipcMain.on`.
 */
import { app, ipcMain, type IpcMainEvent, type IpcMainInvokeEvent } from 'electron';

export interface AppOrigins {
  /** The renderer's folder, as a file: URL ending in a slash. */
  rendererDir: string;
  /** The dev server (electron-vite) while developing, else null. */
  devUrl: string | null;
}

/** Is this frame URL one of the app's own pages? */
export function isAppUrl(url: string | null | undefined, origins: AppOrigins): boolean {
  if (!url) return false;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  if (parsed.protocol === 'file:') {
    const dir = new URL(origins.rendererDir);
    // Compare decoded paths: `..` segments are already resolved by the URL parser.
    return decodeURIComponent(parsed.pathname).startsWith(decodeURIComponent(dir.pathname));
  }
  if (origins.devUrl) {
    try {
      return parsed.origin === new URL(origins.devUrl).origin;
    } catch {
      return false;
    }
  }
  return false;
}

interface SenderFrame {
  url: string;
  parent: unknown;
}

/** Did this event come from a top frame showing one of the app's own pages? */
export function fromApp(
  event: { senderFrame?: SenderFrame | null },
  origins: AppOrigins = appOrigins(),
): boolean {
  const frame = event.senderFrame;
  return !!frame && frame.parent === null && isAppUrl(frame.url, origins);
}

let origins: AppOrigins | null = null;
function appOrigins(): AppOrigins {
  // The bundle is out/main/*.js; the pages are out/renderer/ (as `index.ts` loads them).
  origins ??= {
    rendererDir: new URL('../renderer/', import.meta.url).href,
    devUrl: !app.isPackaged ? (process.env.ELECTRON_RENDERER_URL ?? null) : null,
  };
  return origins;
}

const refused = (channel: string) => {
  console.warn(`IPC ${channel} refused: not from the app's own page`);
};

// The same listener types as ipcMain's (arguments come from the page, so they're checked
// by each handler).
/* eslint-disable @typescript-eslint/no-explicit-any */
export function ipcHandle(
  channel: string,
  handler: (event: IpcMainInvokeEvent, ...args: any[]) => unknown,
): void {
  ipcMain.handle(channel, (event, ...args: any[]) => {
    if (!fromApp(event)) {
      refused(channel);
      throw new Error('Not allowed');
    }
    return handler(event, ...args);
  });
}

/**
 * Listen on a channel; what it returns stops listening. `sync`: the page waits for an answer
 * (`sendSync`), so a refused one is answered with null.
 */
export function ipcOn(
  channel: string,
  listener: (event: IpcMainEvent, ...args: any[]) => void,
  options: { sync?: boolean } = {},
): () => void {
  const guarded = (event: IpcMainEvent, ...args: any[]) => {
    if (!fromApp(event)) {
      refused(channel);
      if (options.sync) event.returnValue = null;
      return;
    }
    listener(event, ...args);
  };
  ipcMain.on(channel, guarded);
  return () => ipcMain.removeListener(channel, guarded);
}
/* eslint-enable @typescript-eslint/no-explicit-any */
