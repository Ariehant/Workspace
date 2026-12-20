import { describe, expect, it, vi } from 'vitest';

const handlers = new Map<string, (...args: unknown[]) => unknown>();
vi.mock('electron', () => ({
  app: { isPackaged: true },
  ipcMain: {
    handle: (channel: string, fn: (...args: unknown[]) => unknown) => handlers.set(channel, fn),
    on: (channel: string, fn: (...args: unknown[]) => unknown) => handlers.set(channel, fn),
    removeListener: (channel: string) => handlers.delete(channel),
  },
}));
const { fromApp, ipcHandle, ipcOn, isAppUrl } = await import('./ipc-guard');

const packaged = {
  rendererDir: 'file:///opt/Workspace/resources/app.asar/out/renderer/',
  devUrl: null,
};
const dev = { rendererDir: 'file:///src/out/renderer/', devUrl: 'http://localhost:5173' };
const top = (url: string) => ({ senderFrame: { url, parent: null } });

describe('IPC answers the app’s own pages only', () => {
  it('knows the app’s pages', () => {
    const page = 'file:///opt/Workspace/resources/app.asar/out/renderer/index.html#/capture';
    expect(isAppUrl(page, packaged)).toBe(true);
    expect(
      isAppUrl('file:///opt/Workspace/resources/app.asar/out/renderer/../main/x.html', packaged),
    ).toBe(false);
    expect(isAppUrl('file:///home/ada/Downloads/evil.html', packaged)).toBe(false);
    expect(isAppUrl('https://evil.example/', packaged)).toBe(false);
    expect(isAppUrl('http://localhost:5173/', packaged)).toBe(false);
    expect(isAppUrl('http://localhost:5173/#/x', dev)).toBe(true);
    expect(isAppUrl('http://localhost:5174/', dev)).toBe(false);
    expect(isAppUrl('', packaged)).toBe(false);
    expect(isAppUrl('not a url', packaged)).toBe(false);
  });

  it('only from a top frame (never an embed), and only while it still exists', () => {
    const page = 'file:///opt/Workspace/resources/app.asar/out/renderer/index.html';
    expect(fromApp(top(page), packaged)).toBe(true);
    expect(fromApp({ senderFrame: { url: page, parent: {} } }, packaged)).toBe(false);
    expect(fromApp({ senderFrame: null }, packaged)).toBe(false);
    expect(fromApp({}, packaged)).toBe(false);
  });

  it('refuses invokes and messages from anywhere else', async () => {
    const seen: unknown[] = [];
    ipcHandle('t:handle', (_e, x) => x);
    const stop = ipcOn('t:on', (_e, x) => seen.push(x));
    const stopSync = ipcOn('t:sync', (e) => ((e as { returnValue: unknown }).returnValue = 'key'), {
      sync: true,
    });
    const evil = top('https://evil.example/');
    expect(() => handlers.get('t:handle')!(evil, 1)).toThrow('Not allowed');
    handlers.get('t:on')!(evil, 2);
    expect(seen).toEqual([]);
    const syncEvent = { ...evil, returnValue: undefined as unknown };
    handlers.get('t:sync')!(syncEvent);
    expect(syncEvent.returnValue).toBeNull();
    stop();
    stopSync();
    expect(handlers.has('t:on')).toBe(false);
  });
});
