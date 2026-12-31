import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { SyncHub, unbundleSealed, type DocPolicy } from './hub';
import { SCOPE_ENCRYPTED } from './messages';
import { MemoryLogStore } from './memory';
import { NoAccessError, PartialClient, type PartialCodec } from './partial';
import { TestNet, seeded, until } from './test-net';
import { Replica, contents } from './test-replica';

const WS = 'ws';

/** A browser tab: a Y.Doc per open doc, wired to a PartialClient. */
function tab(
  net: TestNet,
  id: string,
  policy?: DocPolicy,
  codec?: PartialCodec,
  scopes = [] as never[],
) {
  const docs = new Map<string, Y.Doc>();
  const REMOTE = Symbol('remote');
  const events: string[] = [];
  const client = new PartialClient({
    connect: net.connector(id, WS, policy ? { policy, scopes } : {}),
    deviceId: id,
    sealedDocs: !!codec,
    codec,
    scopeOf: (docId) => (docId.startsWith('s:') ? 's' : null),
    backoff: { minMs: 1, maxMs: 10 },
    onUpdate: (docId, update) => {
      const doc = docs.get(docId);
      if (doc) Y.applyUpdate(doc, update, REMOTE);
    },
    onReset: (docId, state) => {
      events.push(`reset ${docId}`);
      const doc = new Y.Doc();
      Y.applyUpdate(doc, state, REMOTE);
      docs.set(docId, doc);
    },
    onRevoked: (docIds) => events.push(`revoked ${docIds.join(',')}`),
  });
  const open = async (docId: string) => {
    const doc = new Y.Doc();
    docs.set(docId, doc);
    Y.applyUpdate(doc, await client.open(docId), REMOTE);
    doc.on('update', (update: Uint8Array, origin: unknown) => {
      if (origin !== REMOTE) client.push(docId, update);
    });
    return doc;
  };
  return { client, docs, open, events };
}

describe('PartialClient', () => {
  it('opens docs, sends edits, and gets the others’ edits live', async () => {
    const store = new MemoryLogStore();
    const net = new TestNet(new SyncHub(store));
    const desktop = new Replica('desk', net, WS, Math.random);
    desktop.client.start();
    desktop.doc('page').getText('t').insert(0, 'from desktop');
    await until(() => desktop.outbox.length === 0, 5000, 'desktop uploaded');

    const web = tab(net, 'web');
    web.client.start();
    const page = await web.open('page');
    expect(contents(page).t).toBe('from desktop');
    // A doc nobody wrote yet opens empty.
    expect(contents(await web.open('new')).t).toBe('');

    page.getText('t').insert(0, 'web: ');
    await until(
      () => desktop.doc('page').getText('t').toString() === 'web: from desktop',
      5000,
      'desk got it',
    );
    // The hub stores the push (and so sends it to the desktop) before it acknowledges it to
    // the tab: the ack can come a moment after the desktop has the edit.
    await until(() => web.client.unsent === 0, 5000, 'web acked');
    desktop.doc('page').getText('t').insert(0, '! ');
    await until(() => page.getText('t').toString() === '! web: from desktop', 5000, 'web got it');

    // A closed doc's updates aren't sent to the tab.
    web.client.close('new');
    desktop.doc('new').getText('t').insert(0, 'later');
    await until(() => desktop.outbox.length === 0, 5000, 'stored');
    expect(contents(web.docs.get('new')!).t).toBe('');
    web.client.stop();
    desktop.client.stop();
  });

  it('refuses unreadable docs, and undoes edits the server refuses', async () => {
    const store = new MemoryLogStore();
    const net = new TestNet(new SyncHub(store));
    const desktop = new Replica('desk', net, WS, Math.random);
    desktop.client.start();
    desktop.doc('ro').getText('t').insert(0, 'read only');
    await until(() => desktop.outbox.length === 0, 5000, 'desktop uploaded');

    const web = tab(net, 'web', {
      canRead: (docId) => docId !== 'secret',
      canWrite: (docId) => docId !== 'ro',
    });
    web.client.start();
    await expect(web.client.open('secret')).rejects.toBeInstanceOf(NoAccessError);
    const ro = await web.open('ro');
    ro.getText('t').insert(0, 'mine: ');
    await until(() => web.events.includes('reset ro'), 5000, 'the edit undone');
    expect(contents(web.docs.get('ro')!).t).toBe('read only');
    expect(web.client.unsent).toBe(0);
    expect(contents(desktop.doc('ro')).t).toBe('read only');
    web.client.stop();
    desktop.client.stop();
  });

  it('resends unacknowledged edits and catches up after reconnecting', async () => {
    const rng = seeded(7);
    const store = new MemoryLogStore();
    const net = new TestNet(new SyncHub(store), rng);
    const desktop = new Replica('desk', net, WS, rng);
    const web = tab(net, 'web');
    desktop.client.start();
    web.client.start();
    const page = await web.open('page');

    // Offline: the tab edits, and so does the desktop.
    net.offline.add('web');
    for (const link of net.linksOf('web')) link.cut();
    await until(() => web.client.state.state === 'offline', 5000, 'offline');
    page.getText('t').insert(0, 'offline web edit. ');
    expect(web.client.unsent).toBeGreaterThan(0);
    desktop.doc('page').getText('t').insert(0, 'desktop edit. ');

    net.offline.delete('web');
    web.client.retryNow();
    await until(
      () =>
        web.client.unsent === 0 &&
        page.getText('t').toString() === desktop.doc('page').getText('t').toString() &&
        page.getText('t').length > 30,
      5000,
      'converged',
    );
    expect(web.client.state.state).toBe('live');
    web.client.stop();
    desktop.client.stop();
  });

  it('survives dropped and duplicated messages', async () => {
    const rng = seeded(3);
    const store = new MemoryLogStore();
    const net = new TestNet(new SyncHub(store), rng);
    net.duplicate = 0.1;
    const desktop = new Replica('desk', net, WS, rng);
    const web = tab(net, 'web');
    desktop.client.start();
    web.client.start();
    const page = await web.open('page');
    for (let i = 0; i < 60; i++) {
      if (i % 2) page.getText('t').insert(0, `w${i} `);
      else desktop.doc('page').getText('t').insert(0, `d${i} `);
      if (i % 15 === 7) for (const link of net.linksOf('web')) link.cut();
      await new Promise((r) => setTimeout(r, 1));
    }
    net.duplicate = 0;
    await until(
      () =>
        web.client.unsent === 0 &&
        desktop.outbox.length === 0 &&
        page.getText('t').toString() === desktop.doc('page').getText('t').toString(),
      10_000,
      'converged',
    );
    expect(page.getText('t').toString().split(' ').filter(Boolean)).toHaveLength(60);
    web.client.stop();
    desktop.client.stop();
  });

  describe('with a codec (end-to-end encrypted scopes)', () => {
    // Docs `s:…` are sealed: here "sealing" puts 0xEE before the Yjs bytes, for a tab that
    // has the key (the hub only checks that first byte, as the server checks a signature).
    const policy = (): DocPolicy => ({
      canRead: () => true,
      canWrite: () => true,
      sealed: (d) => d.startsWith('s:'),
      checkSealed: (_d, update) => (update[0] === 0xee ? 1 : null),
    });
    const scopes = [
      {
        id: 's',
        kind: 'teamspace',
        name: 'Vault',
        treeDoc: 's:tree',
        parent: '',
        role: 'edit',
        flags: SCOPE_ENCRYPTED,
      },
    ] as never[];
    const codec = (hasKey: () => boolean): PartialCodec => ({
      seal: (docId, update) =>
        !docId.startsWith('s:') ? update : hasKey() ? Uint8Array.from([0xee, ...update]) : null,
      open: (_docId, data) => {
        if (data[0] !== 0xb1) return data;
        if (!hasKey()) return null;
        const items = unbundleSealed(data).map((u) => u.subarray(1));
        return items.length === 0 ? null : Y.mergeUpdates(items);
      },
    });

    it('seals what it sends, holds back what it can’t seal yet, and reads once it can', async () => {
      const store = new MemoryLogStore();
      const net = new TestNet(new SyncHub(store));
      const ada = tab(
        net,
        'ada',
        policy(),
        codec(() => true),
        scopes,
      );
      let linHasKey = false;
      const lin = tab(
        net,
        'lin',
        policy(),
        codec(() => linHasKey),
        scopes,
      );
      ada.client.start();
      lin.client.start();

      const page = await ada.open('s:page');
      page.getText('t').insert(0, 'secret');
      await until(() => ada.client.unsent === 0, 5000, 'ada sent it');
      // Stored sealed, as sent.
      const rows = await store.sealedRows(WS, 's:page');
      expect(rows.length).toBeGreaterThan(0);
      expect(rows.every((r) => r[0] === 0xee)).toBe(true);

      // Lin has no key: the page opens empty, and his edit waits.
      const linPage = await lin.open('s:page');
      expect(contents(linPage).t).toBe('');
      linPage.getText('t').insert(0, 'lin: ');
      await new Promise((r) => setTimeout(r, 50));
      expect(lin.client.unsent).toBe(1);
      expect((await store.sealedRows(WS, 's:page')).length).toBe(rows.length);

      // The key arrives: what waited goes, and the page is asked for again.
      linHasKey = true;
      lin.client.resend();
      lin.client.reload(['s:page']);
      // Both wrote at the start of an empty page without seeing each other, so Yjs orders the
      // two inserts by client id: 'lin: secret' or 'secretlin: ', either is right.
      const both = (t: string) => t.length === 11 && t.includes('lin: ') && t.includes('secret');
      await until(() => both(contents(lin.docs.get('s:page')!).t), 5000, 'lin reads');
      await until(
        () => contents(page).t === contents(lin.docs.get('s:page')!).t,
        5000,
        'ada gets lin’s edit',
      );
      expect(lin.client.unsent).toBe(0);
    });
  });
});
