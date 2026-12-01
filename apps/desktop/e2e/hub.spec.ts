/**
 * The local hub: the desktop starts it (one process, one port on 127.0.0.1), puts its
 * workspace there and keeps it current, live both ways with any other app on the hub (here a
 * test client in place of the calendar), and the hub leaves once the app has quit.
 */
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WORKSPACE_DOC_ID, listPages, setPageTitle } from '@workspace/core';
import { SyncClient, type ClientStore, type OutboxEntry } from '@workspace/sync';
import WebSocket from 'ws';
import * as Y from 'yjs';
import { editor, expect, launchApp, sidebarTitles, test } from './helpers';

interface HubFile {
  port: number;
  token: string;
  pid: number;
}

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

/** Another app on the hub: a replica of the workspace, as the calendar will be. */
function otherApp(hub: HubFile, workspaceId: string) {
  const docs = new Map<string, Y.Doc>();
  const REMOTE = Symbol('remote');
  let outbox: OutboxEntry[] = [];
  let cursor = 0;
  let next = 1;
  const doc = (id: string) => {
    let d = docs.get(id);
    if (!d) {
      d = new Y.Doc();
      d.on('update', (update: Uint8Array, origin: unknown) => {
        if (origin === REMOTE) return;
        outbox.push({ localId: next++, docId: id, update });
        client.flush();
      });
      docs.set(id, d);
    }
    return d;
  };
  const store: ClientStore = {
    cursor: () => cursor,
    pending: (limit) => outbox.slice(0, limit),
    acknowledge: (ids) => {
      outbox = outbox.filter((e) => !ids.includes(e.localId));
    },
    applyRemote: (items, c) => {
      for (const item of items) Y.applyUpdate(doc(item.docId), item.update, REMOTE);
      cursor = c;
    },
  };
  const client = new SyncClient({
    store,
    deviceId: 'other-app',
    connect: (handlers) => {
      const ws = new WebSocket(`ws://127.0.0.1:${hub.port}/api/sync/${workspaceId}`, {
        headers: { authorization: `Bearer ${hub.token}` },
      });
      ws.binaryType = 'nodebuffer';
      ws.on('open', () => handlers.onOpen());
      ws.on('message', (data) => handlers.onMessage(data as Buffer));
      ws.on('close', (code, reason) => handlers.onClose(code, reason.toString()));
      ws.on('error', () => {});
      return { send: (data) => ws.send(data), close: () => ws.close() };
    },
  });
  client.start();
  return { client, doc, titles: () => listPages(doc(WORKSPACE_DOC_ID)).map((p) => p.title) };
}

test('the desktop syncs its workspace through the local hub, which leaves once it has quit', async () => {
  test.setTimeout(120_000);
  const dir = mkdtempSync(join(tmpdir(), 'workspace-hub-e2e-'));
  const hubDir = join(dir, 'hub');
  let other: ReturnType<typeof otherApp> | null = null;
  try {
    const { app, window } = await launchApp(dir);
    // The desktop started the hub: it says where it listens.
    await expect.poll(() => existsSync(join(hubDir, 'hub.json')), { timeout: 20_000 }).toBe(true);
    const hub = JSON.parse(readFileSync(join(hubDir, 'hub.json'), 'utf8')) as HubFile;
    expect(alive(hub.pid)).toBe(true);
    const info = async () =>
      (await (
        await fetch(`http://127.0.0.1:${hub.port}/hub/info`, {
          headers: { authorization: `Bearer ${hub.token}` },
        })
      ).json()) as { workspaces: { id: string; latest: number }[]; connections: number };
    // Its workspace went up, all of it.
    await expect.poll(async () => (await info()).workspaces.length, { timeout: 20_000 }).toBe(1);
    const workspaceId = (await info()).workspaces[0]!.id;

    // A page made in the app reaches another app on the hub, live...
    await window.getByRole('button', { name: 'New page' }).first().click();
    await window.getByLabel('Page title').fill('Gearbox review');
    await window.getByLabel('Page title').press('Enter');
    await expect(editor(window)).toBeFocused();
    other = otherApp(hub, workspaceId);
    await expect.poll(() => other!.titles(), { timeout: 20_000 }).toContain('Gearbox review');

    // ... and that app's change reaches the desktop.
    const page = listPages(other.doc(WORKSPACE_DOC_ID)).find((p) => p.title === 'Gearbox review')!;
    setPageTitle(other.doc(WORKSPACE_DOC_ID), page.id, 'Gearbox review (Friday)');
    await expect(sidebarTitles(window).filter({ hasText: 'Gearbox review (Friday)' })).toHaveCount(
      1,
      { timeout: 20_000 },
    );
    await expect.poll(async () => (await info()).connections).toBe(2);

    // The hub stays while another app uses it, and leaves soon after the last one.
    other.client.stop();
    other = null;
    await app.close();
    await expect.poll(() => alive(hub.pid), { timeout: 20_000 }).toBe(false);
    expect(existsSync(join(hubDir, 'hub.json'))).toBe(false);

    // Started again, the desktop starts a new hub and finds its workspace there.
    const again = await launchApp(dir);
    await expect.poll(() => existsSync(join(hubDir, 'hub.json')), { timeout: 20_000 }).toBe(true);
    const next = JSON.parse(readFileSync(join(hubDir, 'hub.json'), 'utf8')) as HubFile;
    expect(next.pid).not.toBe(hub.pid);
    const res = await fetch(`http://127.0.0.1:${next.port}/hub/info`, {
      headers: { authorization: `Bearer ${next.token}` },
    });
    const nextInfo = (await res.json()) as { workspaces: { id: string }[]; connections: number };
    expect(nextInfo.workspaces.map((w) => w.id)).toEqual([workspaceId]);
    await expect(
      sidebarTitles(again.window).filter({ hasText: 'Gearbox review (Friday)' }),
    ).toHaveCount(1);
    await again.app.close();
    await expect.poll(() => alive(next.pid), { timeout: 20_000 }).toBe(false);
  } finally {
    other?.client.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});
