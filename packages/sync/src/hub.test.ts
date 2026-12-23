import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import {
  EMPTY_BUNDLE,
  SyncHub,
  bundleSealed,
  unbundleSealed,
  type Access,
  type DocPolicy,
  type HubOptions,
  type Peer,
} from './hub';
import { MemoryLogStore } from './memory';
import {
  CloseCode,
  PROTOCOL_VERSION,
  ProtocolError,
  SCOPE_ENCRYPTED,
  decodeServer,
  encodeClient,
  type ClientMessage,
  type ServerMessage,
} from './messages';
import { decodeAwareness, encodeAwareness, presenceColor } from './presence';
import { sleep, until } from './test-net';
import { contentsOf } from './test-replica';

const WS = 'ws';

/** An update that appends `text` to a doc's text (from its own client). */
function edit(text: string): Uint8Array {
  const doc = new Y.Doc();
  doc.getText('t').insert(0, text);
  return Y.encodeStateAsUpdate(doc);
}

function setup(options: HubOptions = {}) {
  const store = new MemoryLogStore();
  const hub = new SyncHub(store, options);
  const open = (access: Access = {}) => {
    const received: ServerMessage[] = [];
    const peer = {
      closed: null as null | { code: number; reason: string },
      buffered: 0,
      send: (data: Uint8Array) => received.push(decodeServer(data)),
      close(code: number, reason: string) {
        this.closed = { code, reason };
      },
    };
    const connection = hub.connect(
      WS,
      {
        ...peer,
        buffered: () => peer.buffered,
        close: peer.close.bind(peer),
        send: peer.send,
      } as Peer,
      access,
    );
    const send = (message: ClientMessage) => connection.receive(encodeClient(message));
    const hello = (
      cursor = 0,
      deviceId = 'dev',
      mode: 'replica' | 'partial' | 'signal' = 'replica',
      protocol = PROTOCOL_VERSION,
    ) => send({ type: 'hello', protocol, mode, cursor, deviceId, known: [] });
    return { received, peer, connection, send, hello, hub };
  };
  return { store, hub, open };
}

const setupHubOf = (c: { hub: SyncHub }) => c.hub;

const ofType = <T extends ServerMessage['type']>(list: ServerMessage[], type: T) =>
  list.filter((m): m is Extract<ServerMessage, { type: T }> => m.type === type);

describe('SyncHub', () => {
  it('needs a hello first, and the same protocol version', async () => {
    const { open } = setup();
    const a = open();
    a.send({ type: 'open', docId: 'x' });
    await until(() => a.peer.closed !== null);
    expect(a.peer.closed!.code).toBe(CloseCode.protocol);
    expect(a.received[0]).toMatchObject({ type: 'error', code: 'protocol' });

    const b = open();
    b.send({ type: 'hello', protocol: 99, mode: 'replica', cursor: 0, deviceId: 'd', known: [] });
    await until(() => b.peer.closed !== null);
    expect(b.peer.closed).toEqual({ code: CloseCode.protocol, reason: 'Protocol version' });

    const c = open();
    c.connection.receive(new Uint8Array([200, 1]));
    await until(() => c.peer.closed !== null);
    expect(c.peer.closed!.code).toBe(CloseCode.protocol);
  });

  it('catches up in batches, merged per doc, and acknowledges pushes', async () => {
    const { store, open } = setup({ batchRows: 4, batchBytes: 10_000 });
    for (let i = 0; i < 10; i++) {
      await store.append(WS, [
        { docId: i % 2 ? 'odd' : 'even', data: edit(`${i}`), deviceId: 'x' },
      ]);
    }
    const a = open();
    a.hello(3);
    await until(() => ofType(a.received, 'caught-up').length === 1);
    const updates = ofType(a.received, 'updates');
    expect(updates.map((u) => u.cursor)).toEqual([7, 10]);
    // Rows 4–7 hold two docs: one merged update each.
    expect(updates[0]!.items.map((i) => i.docId).sort()).toEqual(['even', 'odd']);
    expect(ofType(a.received, 'caught-up')[0]!.cursor).toBe(10);

    a.send({ type: 'push', items: [{ localId: 5, docId: 'even', update: edit('new') }] });
    await until(() => ofType(a.received, 'ack').length === 1);
    expect(ofType(a.received, 'ack')[0]!.items).toEqual([{ localId: 5, seq: 11, denied: false }]);
    // Its own update isn't sent back, but the cursor still moves past it.
    await until(() => ofType(a.received, 'updates').length === 3);
    expect(ofType(a.received, 'updates')[2]).toEqual({ type: 'updates', cursor: 11, items: [] });
  });

  it('splits large catch-ups by size', async () => {
    const { store, open } = setup({ batchRows: 100, batchBytes: 50 });
    const big = edit('x'.repeat(40));
    for (let i = 0; i < 6; i++)
      await store.append(WS, [{ docId: `d${i}`, data: big, deviceId: null }]);
    const a = open();
    a.hello(0);
    await until(() => ofType(a.received, 'caught-up').length === 1);
    expect(ofType(a.received, 'updates').map((u) => u.cursor)).toEqual([1, 2, 3, 4, 5, 6]);
  });

  it('broadcasts pushes to the other connections, live', async () => {
    const appended: string[] = [];
    const { open } = setup({ onAppend: (ws) => appended.push(ws) });
    const a = open();
    const b = open();
    a.hello(0, 'A');
    b.hello(0, 'B');
    await until(() => ofType(b.received, 'caught-up').length === 1);
    a.send({ type: 'push', items: [{ localId: 1, docId: 'p', update: edit('hi') }] });
    await until(() => ofType(b.received, 'updates').length === 1);
    const [update] = ofType(b.received, 'updates');
    expect(update!.cursor).toBe(1);
    expect(contentsOf(update!.items[0]!.update).t).toBe('hi');
    expect(appended).toEqual([WS]);
  });

  it('sends updates appended by another process after a gap', async () => {
    const { store, hub, open } = setup({ batchRows: 50 });
    const a = open();
    const b = open();
    a.hello(0, 'A');
    b.hello(0, 'B');
    await until(() => ofType(b.received, 'caught-up').length === 1);
    a.send({ type: 'push', items: [{ localId: 1, docId: 'p', update: edit('1') }] });
    await until(() => ofType(b.received, 'updates').length === 1);
    // Someone else appends seq 2 directly; then A pushes seq 3 through the hub. B must
    // get 2 as well, not jump from 1 to 3.
    await store.append(WS, [{ docId: 'q', data: edit('2'), deviceId: 'other' }]);
    a.send({ type: 'push', items: [{ localId: 2, docId: 'p', update: edit('3') }] });
    await until(() => ofType(b.received, 'updates').at(-1)?.cursor === 3);
    const docs = ofType(b.received, 'updates').flatMap((u) => u.items.map((i) => i.docId));
    expect(docs.sort()).toEqual(['p', 'p', 'q']);

    // And notify() sends what another process appended, without waiting for a push.
    await store.append(WS, [{ docId: 'q', data: edit('4'), deviceId: 'other' }]);
    hub.notify(WS);
    await until(() => ofType(b.received, 'updates').at(-1)?.cursor === 4);

    // A new connection catches up across the gap in the in-memory ring (1, 3).
    const c = open();
    c.hello(0, 'C');
    await until(() => ofType(c.received, 'caught-up').length === 1);
    expect(ofType(c.received, 'caught-up')[0]!.cursor).toBe(4);
  });

  it('opens docs for partial clients', async () => {
    const { store, open } = setup();
    await store.append(WS, [{ docId: 'p', data: edit('old'), deviceId: null }]);
    const web = open();
    const desk = open();
    web.hello(0, 'web', 'partial');
    desk.hello(0, 'desk');
    // A partial client doesn't catch up.
    await until(() => ofType(web.received, 'caught-up').length === 1);
    expect(ofType(web.received, 'caught-up')[0]!.cursor).toBe(1);
    expect(ofType(web.received, 'updates')).toEqual([]);

    web.send({ type: 'open', docId: 'p' });
    await until(() => ofType(web.received, 'state').length === 1);
    expect(contentsOf(ofType(web.received, 'state')[0]!.update).t).toBe('old');
    web.send({ type: 'open', docId: 'empty' });
    await until(() => ofType(web.received, 'state').length === 2);
    expect(contentsOf(ofType(web.received, 'state')[1]!.update).t).toBe('');

    // Only open docs' updates reach it.
    await until(() => ofType(desk.received, 'caught-up').length === 1);
    desk.send({
      type: 'push',
      items: [
        { localId: 1, docId: 'p', update: edit('new') },
        { localId: 2, docId: 'other', update: edit('x') },
      ],
    });
    await until(() => ofType(web.received, 'updates').length === 1);
    expect(ofType(web.received, 'updates')[0]!.items.map((i) => i.docId)).toEqual(['p']);

    web.send({ type: 'close', docId: 'p' });
    desk.send({ type: 'push', items: [{ localId: 3, docId: 'p', update: edit('more') }] });
    await until(() => ofType(desk.received, 'ack').length === 2);
    await sleep(10);
    expect(ofType(web.received, 'updates')).toHaveLength(1);

    // Replicas can't open docs.
    desk.send({ type: 'open', docId: 'p' });
    await until(() => desk.peer.closed !== null);
    expect(desk.peer.closed!.code).toBe(CloseCode.protocol);
  });

  it('sends a doc’s copy from the log when told it was replaced', async () => {
    const { store, open } = setup();
    await store.append(WS, [{ docId: 'p', data: edit('server text'), deviceId: null }]);
    const desk = open();
    const web = open();
    desk.hello(0, 'desk');
    web.hello(0, 'web', 'partial');
    await until(() => ofType(desk.received, 'caught-up').length === 1);
    await until(() => ofType(web.received, 'caught-up').length === 1);
    desk.connection.resetDoc('p');
    web.connection.resetDoc('p');
    await until(() => ofType(desk.received, 'state').length === 1);
    const [state] = ofType(desk.received, 'state');
    expect(state!.docId).toBe('p');
    expect(contentsOf(state!.update).t).toBe('server text');
    // A partial client only hears of docs it has open.
    await sleep(10);
    expect(ofType(web.received, 'state')).toEqual([]);
  });

  it('refuses malformed updates', async () => {
    const { store, open } = setup();
    const a = open();
    a.hello(0);
    a.send({
      type: 'push',
      items: [{ localId: 1, docId: 'p', update: new Uint8Array([9, 9, 9]) }],
    });
    await until(() => a.peer.closed !== null);
    expect(a.peer.closed!.code).toBe(CloseCode.protocol);
    expect(await store.latest(WS)).toBe(0);
  });

  it('stores only what the policy allows, and sends the server’s copy of the rest', async () => {
    const { store, open } = setup();
    await store.append(WS, [{ docId: 'ro', data: edit('server text'), deviceId: null }]);
    const writes: [string, string | null][] = [];
    const policy: DocPolicy = {
      canRead: (docId) => docId !== 'secret',
      canWrite: async (docId, scope) => {
        writes.push([docId, scope]);
        return docId === 'p';
      },
    };
    const a = open({ policy, userId: 'u1' });
    a.hello(0, 'A');
    a.send({
      type: 'push',
      items: [
        { localId: 1, docId: 'ro', update: edit('mine') },
        { localId: 2, docId: 'p', update: edit('fine'), scope: 's1' },
        { localId: 3, docId: 'secret', update: edit('sneaky') },
      ],
    });
    await until(() => ofType(a.received, 'revoke').length > 0);
    // Refused ones are asked once more, after the rest of the push.
    expect(writes).toEqual([
      ['ro', null],
      ['p', 's1'],
      ['secret', null],
      ['ro', null],
      ['secret', null],
    ]);
    expect(ofType(a.received, 'ack')[0]!.items).toEqual([
      { localId: 1, seq: 0, denied: true },
      { localId: 2, seq: 2, denied: false },
      { localId: 3, seq: 0, denied: true },
    ]);
    // Readable: the server's copy to start over from. Unreadable: taken away.
    const [state] = ofType(a.received, 'state');
    expect(state!.docId).toBe('ro');
    expect(contentsOf(state!.update).t).toBe('server text');
    expect(ofType(a.received, 'revoke')).toEqual([
      { type: 'revoke', docIds: ['secret'], scopes: [] },
    ]);
    expect(a.peer.closed).toBeNull();
    expect((await store.since(WS, 0, 10)).map((r) => r.docId)).toEqual(['ro', 'p']);
  });

  it('a doc stored elsewhere for one connection (a projection) is shown under its own id', async () => {
    const { store, open } = setup();
    await store.append(WS, [
      { docId: 'db', data: edit('everything'), deviceId: null },
      { docId: 'view:db', data: edit('only mine'), deviceId: null },
    ]);
    const accepted: string[] = [];
    // Lin is restricted: her "db" is kept as "view:db"; she never reads the real one.
    const policy: DocPolicy = {
      canRead: (docId) => docId !== 'db',
      canWrite: () => true,
      storedAs: (docId) => (docId === 'db' ? 'view:db' : docId),
      shownAs: (stored) => (stored === 'view:db' ? 'db' : null),
      accepted: (items) => {
        accepted.push(...items.map((i) => i.docId));
      },
    };
    const lin = open({ policy, userId: 'lin' });
    lin.hello(0, 'L');
    await until(() => ofType(lin.received, 'caught-up').length > 0);
    const docs = ofType(lin.received, 'updates').flatMap((m) => m.items.map((i) => i.docId));
    expect(docs).toEqual(['db']);
    const sent = ofType(lin.received, 'updates').flatMap((m) => m.items);
    expect(contentsOf(sent[0]!.update).t).toBe('only mine');
    // Her edits go to the stored doc; the real one is left to the host.
    lin.send({ type: 'push', items: [{ localId: 1, docId: 'db', update: edit('x') }] });
    await until(() => ofType(lin.received, 'ack').length > 0);
    expect((await store.since(WS, 2, 10)).map((r) => r.docId)).toEqual(['view:db']);
    expect(accepted).toEqual(['view:db']);
    // A web client opening "db" gets the stored doc.
    const web = open({ policy, userId: 'lin' });
    web.hello(0, 'W', 'partial');
    web.send({ type: 'open', docId: 'db' });
    await until(() => ofType(web.received, 'state').length > 0);
    const [state] = ofType(web.received, 'state');
    expect(state!.docId).toBe('db');
    expect(contentsOf(state!.update).t).not.toContain('everything');
  });

  it('a doc compacted in the store (not through the hub) still reaches a connection behind', async () => {
    const { store, hub, open } = setup();
    const a = open();
    a.hello(0, 'A');
    a.send({
      type: 'push',
      items: [1, 2, 3].map((n) => ({ localId: n, docId: 'p', update: edit(`${n}`) })),
    });
    await until(() => ofType(a.received, 'ack').length > 0);
    // The store merges the doc into a new row (4) that the hub's recent rows don't have.
    expect(store.compact(WS, 'p')).toBe(4);
    hub.notify(WS);
    const b = open();
    b.hello(0, 'B');
    await until(() => ofType(b.received, 'caught-up').length > 0);
    expect(ofType(b.received, 'caught-up')[0]!.cursor).toBe(4);
  });

  it('asks a refused doc again after the rest of the push, keeping its updates in order', async () => {
    const { store, open } = setup();
    // "page" may be written once "db" has been (as a new row's page, after its row).
    let dbWritten = false;
    const policy: DocPolicy = {
      canRead: () => true,
      canWrite: (docId) => {
        if (docId === 'db') dbWritten = true;
        return docId === 'db' || dbWritten;
      },
    };
    const a = open({ policy, userId: 'u1' });
    a.hello(0, 'A');
    a.send({
      type: 'push',
      items: [
        { localId: 1, docId: 'page', update: edit('first') },
        { localId: 2, docId: 'page', update: edit('second') },
        { localId: 3, docId: 'db', update: edit('row') },
      ],
    });
    await until(() => ofType(a.received, 'ack').length > 0);
    expect(ofType(a.received, 'ack')[0]!.items.map((i) => i.denied)).toEqual([false, false, false]);
    // Stored in an order that keeps each doc's updates in theirs.
    expect((await store.since(WS, 0, 10)).map((r) => r.docId)).toEqual(['page', 'page', 'db']);
  });

  it('sends only readable docs, refuses opening the rest, and starts with the scopes', async () => {
    const { store, open } = setup();
    const scopes = [
      {
        id: 's1',
        kind: 'teamspace' as const,
        name: 'Lab',
        treeDoc: 'workspace',
        parent: '',
        role: 'edit' as const,
      },
    ];
    const policy: DocPolicy = { canRead: (d) => !d.startsWith('x'), canWrite: () => true };
    const replica = open({ policy, scopes });
    const web = open({ policy, scopes });
    replica.hello(0, 'R');
    web.hello(0, 'W', 'partial');
    await until(() => ofType(replica.received, 'caught-up').length > 0);
    expect(replica.received[0]).toEqual({ type: 'access', scopes });
    expect(web.received[0]).toEqual({ type: 'access', scopes });

    web.send({ type: 'open', docId: 'xsecret' });
    web.send({ type: 'open', docId: 'page' });
    await until(() => ofType(web.received, 'state').length > 0);
    expect(ofType(web.received, 'refused')).toEqual([{ type: 'refused', docId: 'xsecret' }]);

    await store.append(WS, [
      { docId: 'xsecret', data: edit('no'), deviceId: null },
      { docId: 'page', data: edit('yes'), deviceId: null },
    ]);
    // (Another process appended: wake the pumps.)
    setupHubOf(replica).notify(WS);
    await until(() => replica.received.some((m) => m.type === 'updates' && m.cursor === 2));
    const sent = ofType(replica.received, 'updates').flatMap((m) => m.items.map((i) => i.docId));
    expect(sent).toEqual(['page']);
    await until(() => ofType(web.received, 'updates').some((m) => m.items.length > 0));
    expect(ofType(web.received, 'updates').flatMap((m) => m.items.map((i) => i.docId))).toEqual([
      'page',
    ]);
  });

  it('reauthorizes: new scopes, revokes what was lost and backfills what was gained', async () => {
    const { store, open } = setup({ batchBytes: 1 });
    await store.append(WS, [
      { docId: 'a', data: edit('in a'), deviceId: null },
      { docId: 'b1', data: edit('in b1'), deviceId: null },
      { docId: 'b2', data: edit('in b2'), deviceId: null },
    ]);
    let readable = new Set(['a']);
    const policy = (): DocPolicy => ({ canRead: (d) => readable.has(d), canWrite: () => true });
    const r = open({ policy: policy(), scopes: [] });
    r.hello(0, 'R');
    await until(() => ofType(r.received, 'caught-up').length > 0);
    expect(ofType(r.received, 'updates').flatMap((m) => m.items.map((i) => i.docId))).toEqual([
      'a',
    ]);

    readable = new Set(['b1', 'b2']);
    const scopes = [
      {
        id: 'sb',
        kind: 'shared' as const,
        name: '',
        treeDoc: 'tree:sb',
        parent: '',
        role: 'view' as const,
      },
    ];
    r.connection.reauthorize({
      policy: policy(),
      scopes,
      gained: ['b1', 'b2'],
      lost: ['a'],
      lostScopes: ['sa'],
    });
    await until(() => ofType(r.received, 'backfill').flatMap((m) => m.items).length === 2);
    expect(ofType(r.received, 'access').at(-1)).toEqual({ type: 'access', scopes });
    expect(ofType(r.received, 'revoke')).toEqual([
      { type: 'revoke', docIds: ['a'], scopes: ['sa'] },
    ]);
    const backfilled = ofType(r.received, 'backfill').flatMap((m) => m.items);
    expect(backfilled.map((i) => [i.docId, contentsOf(i.update).t])).toEqual([
      ['b1', 'in b1'],
      ['b2', 'in b2'],
    ]);
    // Split by size (a 1-byte budget here: one doc per message).
    expect(ofType(r.received, 'backfill').length).toBe(2);

    // From now on only b-docs come through.
    await store.append(WS, [
      { docId: 'a', data: edit('more a'), deviceId: null },
      { docId: 'b1', data: edit('more b1'), deviceId: null },
    ]);
    setupHubOf(r).notify(WS);
    await until(() => r.received.some((m) => m.type === 'updates' && m.cursor === 5));
    const last = ofType(r.received, 'updates').at(-1)!;
    expect(last.items.map((i) => i.docId)).toEqual(['b1']);
  });

  it('appends the server’s own updates in order, with or without connections', async () => {
    const { store, hub, open } = setup();
    expect(await hub.appendFromServer(WS, [{ docId: 'members', data: edit('one') }])).toEqual([1]);
    const a = open();
    a.hello(0);
    await until(() => ofType(a.received, 'caught-up').length > 0);
    expect(await hub.appendFromServer(WS, [{ docId: 'members', data: edit('two') }])).toEqual([2]);
    await until(() => ofType(a.received, 'updates').flatMap((m) => m.items).length >= 2);
    // Stored as the server's (compacted rows are the ones with no device).
    expect((await store.since(WS, 0, 10)).map((r) => [r.seq, r.deviceId])).toEqual([
      [1, 'server'],
      [2, 'server'],
    ]);
  });

  it('starts over when the client is ahead of the log (restored server)', async () => {
    const { store, open } = setup();
    await store.append(WS, [{ docId: 'p', data: edit('x'), deviceId: null }]);
    const a = open();
    a.hello(50);
    await until(() => ofType(a.received, 'caught-up').length === 1);
    expect(ofType(a.received, 'updates')[0]!.cursor).toBe(1);
    expect(ofType(a.received, 'caught-up')[0]!.cursor).toBe(1);
  });

  it('waits for slow sockets, and closes them if they stay stuck', async () => {
    let now = 0;
    const { store, open } = setup({
      batchRows: 1,
      maxBuffered: 100,
      slowTimeoutMs: 1000,
      now: () => now,
      sleep: async () => {
        now += 100;
        await sleep(0);
      },
    });
    for (let i = 0; i < 3; i++)
      await store.append(WS, [{ docId: 'p', data: edit(`${i}`), deviceId: null }]);
    const a = open();
    a.peer.buffered = 500;
    a.hello(0);
    await sleep(5);
    expect(ofType(a.received, 'updates')).toHaveLength(0);
    // The buffer drains: sending resumes.
    a.peer.buffered = 0;
    await until(() => ofType(a.received, 'caught-up').length === 1);

    const b = open();
    b.peer.buffered = 500;
    b.hello(0);
    await until(() => b.peer.closed !== null);
    expect(b.peer.closed).toEqual({ code: CloseCode.slow, reason: 'Too slow' });
  });

  it('closes everything on shutdown and forgets closed connections', async () => {
    const { hub, open } = setup();
    const a = open();
    open();
    expect(hub.connectionCount).toBe(2);
    a.connection.onSocketClosed();
    expect(hub.connectionCount).toBe(1);
    hub.closeAll();
    expect(hub.connectionCount).toBe(0);
  });
  it('online check: asks the devices of others who may read, passes answers back, limits askers', async () => {
    let now = 1_000_000;
    const { open } = setup({ now: () => now });
    const policy = (readable: string[]): DocPolicy => ({
      canRead: (d) => readable.includes(d),
      canWrite: () => true,
    });
    const ada = open({ userId: 'u-ada', userName: 'Ada', policy: policy(['p']) });
    const bob = open({ userId: 'u-bob', userName: 'Bob', policy: policy(['p']) });
    const bobPhone = open({ userId: 'u-bob', userName: 'Bob', policy: policy(['p']) });
    const adaLaptop = open({ userId: 'u-ada', userName: 'Ada', policy: policy(['p']) });
    const gus = open({ userId: 'u-gus', userName: 'Gus', policy: policy(['q']) });
    for (const [c, d] of [
      [ada, 'A'],
      [bob, 'B'],
      [bobPhone, 'B2'],
      [adaLaptop, 'A2'],
      [gus, 'G'],
    ] as const) {
      c.hello(0, d);
    }

    ada.send({ type: 'ping', docId: 'p', nonce: 'n1', manual: true });
    await until(() => ofType(bobPhone.received, 'pinged').length > 0);
    const [pinged] = ofType(bob.received, 'pinged');
    expect(pinged).toMatchObject({ docId: 'p', fromId: 'u-ada', fromName: 'Ada', manual: true });
    expect(ofType(bobPhone.received, 'pinged')).toHaveLength(1);
    // Not the asker's own devices, and not people who can't read the doc.
    expect(ofType(adaLaptop.received, 'pinged')).toEqual([]);
    expect(ofType(gus.received, 'pinged')).toEqual([]);

    // Bob's devices answer; the asker hears who.
    bob.send({ type: 'pong', ticket: pinged!.ticket });
    bobPhone.send({ type: 'pong', ticket: pinged!.ticket });
    await until(() => ofType(ada.received, 'acked').length === 2);
    expect(ofType(ada.received, 'acked')[0]).toEqual({
      type: 'acked',
      nonce: 'n1',
      userId: 'u-bob',
      name: 'Bob',
    });
    // A made-up ticket goes nowhere.
    gus.send({ type: 'pong', ticket: 'not-a-ticket' });

    // The server lets one check through per 5 s (clients keep to 10 s).
    ada.send({ type: 'ping', docId: 'p', nonce: 'n2', manual: false });
    now += 3_000;
    ada.send({ type: 'ping', docId: 'p', nonce: 'n3', manual: false });
    now += 3_000;
    ada.send({ type: 'ping', docId: 'p', nonce: 'n4', manual: false });
    await until(() => ofType(bob.received, 'pinged').length === 2);
    await sleep(20);
    expect(ofType(bob.received, 'pinged').map((m) => m.manual)).toEqual([true, false]);

    // An answer after 30 s isn't passed on.
    const late = ofType(bob.received, 'pinged')[1]!;
    now += 31_000;
    bob.send({ type: 'pong', ticket: late.ticket });
    await sleep(20);
    expect(ofType(ada.received, 'acked')).toHaveLength(2);
    // A doc the asker can't read: nobody is asked.
    gus.send({ type: 'ping', docId: 'p', nonce: 'g', manual: true });
    await sleep(20);
    expect(ofType(bob.received, 'pinged')).toHaveLength(2);
  });

  it('signal connections: presence, pings and notifications, but no updates and no pushes', async () => {
    const { open, hub } = setup();
    const readable: DocPolicy = { canRead: (d) => d === 'p', canWrite: () => true };
    const writer = open({ userId: 'u-ada', userName: 'Ada', policy: readable });
    writer.hello(0, 'A');
    writer.send({ type: 'push', items: [{ localId: 1, docId: 'p', update: edit('before') }] });
    await until(() => ofType(writer.received, 'ack').length === 1);

    // Bob's hub, signal only: caught up at once, at the log's end, with no updates.
    const signal = open({ userId: 'u-bob', userName: 'Bob', policy: readable });
    signal.hello(0, 'B-hub', 'signal');
    await until(() => ofType(signal.received, 'caught-up').length === 1);
    expect(ofType(signal.received, 'caught-up')[0]!.cursor).toBe(1);
    writer.send({ type: 'push', items: [{ localId: 2, docId: 'p', update: edit('after') }] });
    await until(() => ofType(writer.received, 'ack').length === 2);
    await sleep(20);
    expect(ofType(signal.received, 'updates')).toEqual([]);

    // Presence both ways.
    const said = (state: object, clientID: number) =>
      encodeAwareness([{ clientID, clock: 1, state: JSON.stringify(state) }]);
    writer.send({ type: 'watch', docId: 'p' });
    signal.send({ type: 'watch', docId: 'p' });
    writer.send({ type: 'awareness', docId: 'p', update: said({ cursor: 1 }, 7) });
    await until(() => ofType(signal.received, 'awareness').length > 0);
    signal.send({ type: 'awareness', docId: 'p', update: said({ cursor: 2 }, 8) });
    await until(() => ofType(writer.received, 'awareness').length > 0);

    // The online check: pinged, and the answer goes back.
    writer.send({ type: 'ping', docId: 'p', nonce: 'n1', manual: true });
    await until(() => ofType(signal.received, 'pinged').length === 1);
    signal.send({ type: 'pong', ticket: ofType(signal.received, 'pinged')[0]!.ticket });
    await until(() => ofType(writer.received, 'acked').length === 1);
    expect(ofType(writer.received, 'acked')[0]).toMatchObject({ userId: 'u-bob', name: 'Bob' });

    // Notifications.
    hub.deliver(WS, 'u-bob', '{"kind":"mention"}');
    await until(() => ofType(signal.received, 'notify').length === 1);

    // A push or an open is a protocol error.
    signal.send({ type: 'push', items: [{ localId: 1, docId: 'p', update: edit('x') }] });
    await until(() => signal.peer.closed !== null);
    expect(signal.peer.closed!.code).toBe(CloseCode.protocol);
    const opener = open({ userId: 'u-bob', policy: readable });
    opener.hello(0, 'B2', 'signal');
    opener.send({ type: 'open', docId: 'p' });
    await until(() => opener.peer.closed !== null);
    expect(opener.peer.closed!.code).toBe(CloseCode.protocol);
  });

  it('presence: stamps the account on each state, relays to readers watching, and cleans up', async () => {
    const { open } = setup();
    const policy = (readable: string[]): DocPolicy => ({
      canRead: (d) => readable.includes(d),
      canWrite: () => true,
    });
    const ada = open({ userId: 'u-ada', userName: 'Ada', policy: policy(['p', 'q']) });
    const bob = open({ userId: 'u-bob', userName: 'Bob', policy: policy(['p', 'q']) });
    const gus = open({ userId: 'u-gus', userName: 'Gus', policy: policy(['q']) });
    for (const c of [ada, bob, gus]) c.hello(0, c === ada ? 'A' : c === bob ? 'B' : 'G');
    const said = (state: object, clientID: number, clock = 1) =>
      encodeAwareness([{ clientID, clock, state: JSON.stringify(state) }]);
    const awarenessOf = (c: typeof ada) =>
      ofType(c.received, 'awareness').flatMap((m) =>
        decodeAwareness(m.update).map((e) => ({ doc: m.docId, ...e, state: JSON.parse(e.state) })),
      );

    ada.send({ type: 'watch', docId: 'p' });
    bob.send({ type: 'watch', docId: 'p' });
    gus.send({ type: 'watch', docId: 'p' }); // can't read p: ignored
    // Ada claims to be someone else: the server says who she is.
    ada.send({
      type: 'awareness',
      docId: 'p',
      update: said({ user: { id: 'u-bob', name: 'Bob (not really)' }, cursor: 3 }, 11),
    });
    await until(() => awarenessOf(bob).length > 0);
    expect(awarenessOf(bob)).toEqual([
      expect.objectContaining({
        doc: 'p',
        clientID: 11,
        state: { user: { id: 'u-ada', name: 'Ada', color: presenceColor('u-ada') }, cursor: 3 },
      }),
    ]);
    expect(awarenessOf(ada)).toEqual([]);
    expect(awarenessOf(gus)).toEqual([]);

    // Bob can't move or remove Ada's cursor.
    bob.send({ type: 'awareness', docId: 'p', update: said({ cursor: 99 }, 11, 5) });
    bob.send({ type: 'awareness', docId: 'p', update: said({ cursor: 1 }, 22) });
    await until(() => awarenessOf(ada).length > 0);
    expect(awarenessOf(ada).map((e) => e.clientID)).toEqual([22]);

    // Someone starting to watch sees who's there; presence for unwatched docs goes nowhere.
    const late = open({ userId: 'u-mo', userName: 'Mo', policy: policy(['p']) });
    late.hello(0, 'M');
    late.send({ type: 'awareness', docId: 'p', update: said({ cursor: 0 }, 33) });
    late.send({ type: 'watch', docId: 'p' });
    await until(() => awarenessOf(late).length > 0);
    expect(
      awarenessOf(late)
        .map((e) => e.clientID)
        .sort(),
    ).toEqual([11, 22]);
    await sleep(20);
    expect(awarenessOf(ada).map((e) => e.clientID)).toEqual([22]);

    // Bob goes: the others see his client removed, at its clock (so it can come back).
    bob.connection.onSocketClosed();
    await until(() => awarenessOf(ada).some((e) => e.clientID === 22 && e.state === null));
    expect(awarenessOf(ada).at(-1)).toMatchObject({ clientID: 22, clock: 1, state: null });

    // Ada loses access to p: she stops watching it, and her cursor goes.
    ada.connection.reauthorize({ policy: policy(['q']), scopes: [], gained: [], lost: ['p'] });
    await until(() => awarenessOf(late).some((e) => e.clientID === 11 && e.state === null));
  });

  describe('sealed docs (end-to-end encrypted scopes)', () => {
    // Docs `s:…` are in an encrypted scope; a "sealed update" here is any bytes starting
    // with 0xEE (the real check is the server's verifyUpdate), sealed under epoch 3.
    const sealed = (...rest: number[]) => Uint8Array.from([0xee, ...rest]);
    const policy = (): DocPolicy => ({
      canRead: () => true,
      canWrite: () => true,
      sealed: (d) => d.startsWith('s:'),
      checkSealed: (_d, update) => (update[0] === 0xee ? 3 : null),
    });
    const scopes = [
      {
        id: 'p',
        kind: 'teamspace' as const,
        name: 'Plain',
        treeDoc: 't',
        parent: '',
        role: 'edit' as const,
      },
      {
        id: 's',
        kind: 'teamspace' as const,
        name: 'Sealed',
        treeDoc: 's:tree',
        parent: '',
        role: 'edit' as const,
        flags: SCOPE_ENCRYPTED,
      },
    ];

    it('stores them as they are and passes them on as bundles, never merged', async () => {
      const { store, open } = setup();
      const ada = open({ policy: policy(), scopes });
      const lin = open({ policy: policy(), scopes });
      const web = open({ policy: policy(), scopes });
      ada.hello(0, 'A');
      lin.hello(0, 'L');
      web.hello(0, 'W', 'partial');
      await until(() => ofType(web.received, 'caught-up').length > 0);
      expect(ofType(lin.received, 'access')[0]).toEqual({ type: 'access', scopes });

      ada.send({
        type: 'push',
        items: [
          { localId: 1, docId: 's:page', update: sealed(10) },
          { localId: 2, docId: 's:page', update: sealed(11) },
          { localId: 3, docId: 'plain', update: edit('hi') },
        ],
      });
      await until(() => ofType(ada.received, 'ack').length > 0);
      expect(ofType(ada.received, 'ack')[0]!.items.map((i) => i.denied)).toEqual([
        false,
        false,
        false,
      ]);
      expect(await store.sealedRows(WS, 's:page')).toEqual([sealed(10), sealed(11)]);
      expect(await store.docState(WS, 's:page')).toBeNull();

      await until(() => ofType(lin.received, 'updates').some((m) => m.items.length > 0));
      const got = ofType(lin.received, 'updates').flatMap((m) => m.items);
      const page = got.find((i) => i.docId === 's:page')!;
      expect(unbundleSealed(page.update)).toEqual([sealed(10), sealed(11)]);
      expect(contentsOf(got.find((i) => i.docId === 'plain')!.update).t).toBe('hi');

      web.send({ type: 'open', docId: 's:page' });
      web.send({ type: 'open', docId: 's:empty' });
      await until(() => ofType(web.received, 'state').length === 2);
      const [opened, empty] = ofType(web.received, 'state');
      expect(unbundleSealed(opened!.update)).toEqual([sealed(10), sealed(11)]);
      expect(empty!.update).toEqual(EMPTY_BUNDLE);
    });

    it('refuses what the policy can’t verify, and plain updates for sealed docs', async () => {
      const { store, open } = setup();
      const ada = open({ policy: policy(), scopes });
      ada.hello(0, 'A');
      await until(() => ofType(ada.received, 'caught-up').length > 0);
      ada.send({ type: 'push', items: [{ localId: 1, docId: 's:page', update: sealed(1) }] });
      await until(() => ofType(ada.received, 'ack').length === 1);
      ada.send({
        type: 'push',
        items: [
          { localId: 2, docId: 's:page', update: Uint8Array.from([9, 9]) }, // forged
          { localId: 3, docId: 's:other', update: edit('plain text, not sealed') },
        ],
      });
      await until(() => ofType(ada.received, 'ack').length === 2);
      expect(ofType(ada.received, 'ack')[1]!.items.map((i) => i.denied)).toEqual([true, true]);
      // The server's copy to start again from: the bundle of what it has.
      const states = ofType(ada.received, 'state');
      expect(unbundleSealed(states.find((m) => m.docId === 's:page')!.update)).toEqual([sealed(1)]);
      expect(states.find((m) => m.docId === 's:other')!.update).toEqual(EMPTY_BUNDLE);
      expect(await store.sealedRows(WS, 's:page')).toEqual([sealed(1)]);
      expect(await store.sealedRows(WS, 's:other')).toEqual([]);
      // Bytes that aren't Yjs for a plain doc are still a protocol error.
      ada.send({ type: 'push', items: [{ localId: 4, docId: 'plain', update: sealed(1) }] });
      await until(() => ada.peer.closed !== null);
      expect(ada.peer.closed!.code).toBe(CloseCode.protocol);
    });

    it('a new doc must land where its kind fits (sealed bytes never placed in a plain scope)', async () => {
      const { store, open } = setup();
      const placed = new Map<string, string>();
      const placing: DocPolicy = {
        canRead: () => true,
        // Placement ignores the asked scope: everything new goes to the plain one.
        canWrite: (d) => (placed.has(d) || placed.set(d, 'p'), true),
        sealed: (d, scope) => (placed.has(d) ? placed.get(d) === 's' : scope === 's'),
        checkSealed: () => 3,
      };
      const ada = open({ policy: placing, scopes });
      ada.hello(0, 'A');
      await until(() => ofType(ada.received, 'caught-up').length > 0);
      ada.send({
        type: 'push',
        items: [{ localId: 1, docId: 'new', update: sealed(5), scope: 's' }],
      });
      await until(() => ofType(ada.received, 'ack').length === 1);
      expect(ofType(ada.received, 'ack')[0]!.items[0]!.denied).toBe(true);
      expect(await store.sealedRows(WS, 'new')).toEqual([]);
      expect(await store.docState(WS, 'new')).toBeNull();
    });

    it('still takes version 8 clients, who are never sent sealed docs or encrypted scopes', async () => {
      const { store, open } = setup();
      await store.append(WS, [
        { docId: 's:page', data: sealed(1), deviceId: null, sealedEpoch: 3 },
        { docId: 'plain', data: edit('old app'), deviceId: null },
      ]);
      const old = open({ policy: policy(), scopes });
      old.hello(0, 'OLD', 'replica', 8);
      await until(() => ofType(old.received, 'caught-up').length > 0);
      expect(old.peer.closed).toBeNull();
      expect(ofType(old.received, 'access')[0]).toEqual({ type: 'access', scopes: [scopes[0]] });
      const docs = ofType(old.received, 'updates').flatMap((m) => m.items.map((i) => i.docId));
      expect(docs).toEqual(['plain']);
      const web = open({ policy: policy(), scopes });
      web.hello(0, 'OLDW', 'partial', 8);
      await until(() => ofType(web.received, 'caught-up').length > 0);
      web.send({ type: 'open', docId: 's:page' });
      await until(() => ofType(web.received, 'refused').length > 0);
      // Older than 8 is still refused.
      const older = open({ policy: policy(), scopes });
      older.hello(0, 'ANCIENT', 'replica', 7);
      await until(() => older.peer.closed !== null);
      expect(older.peer.closed!.code).toBe(CloseCode.protocol);
    });

    it('bundles: flattened, framed, and malformed ones refused', () => {
      const a = sealed(1, 2);
      const b = sealed(3);
      const ab = bundleSealed([a, b]);
      expect(ab[0]).toBe(0xb1);
      expect(unbundleSealed(ab)).toEqual([a, b]);
      expect(unbundleSealed(bundleSealed([ab, sealed(4)]))).toEqual([a, b, sealed(4)]);
      expect(unbundleSealed(a)).toEqual([a]);
      expect(unbundleSealed(EMPTY_BUNDLE)).toEqual([]);
      expect(() => unbundleSealed(ab.subarray(0, ab.length - 1))).toThrow(ProtocolError);
      expect(() => unbundleSealed(Uint8Array.from([0xb1, 0xff, 0xff, 0xff, 0xff]))).toThrow(
        ProtocolError,
      );
      expect(() => unbundleSealed(Uint8Array.from([...ab, 0]))).toThrow(ProtocolError);
    });
  });
});
