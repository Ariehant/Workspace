/** A test device: Yjs docs + outbox + cursor, syncing with a hub through a real socket. */
import { SyncClient, type AccessScope, type ClientStore, type OutboxEntry } from '@workspace/sync';
import WebSocket from 'ws';
import * as Y from 'yjs';
import type { RunningHub } from './server';

export function device(
  h: Pick<RunningHub, 'port' | 'token'>,
  workspaceId: string,
  deviceId: string,
) {
  const docs = new Map<string, Y.Doc>();
  let outbox: OutboxEntry[] = [];
  let cursor = 0;
  let scopes: AccessScope[] = [];
  let next = 1;
  /** Where new docs go (the scope sent with their first push). */
  const places = new Map<string, string>();
  const REMOTE = Symbol('remote');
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
    setAccess: (next) => {
      scopes = next;
    },
    applyRemote: (items, c) => {
      for (const item of items) Y.applyUpdate(doc(item.docId), item.update, REMOTE);
      cursor = c;
    },
    applyBackfill: (items) => {
      for (const item of items) Y.applyUpdate(doc(item.docId), item.update, REMOTE);
    },
    reset: (docId, state) => {
      const fresh = new Y.Doc();
      Y.applyUpdate(fresh, state);
      docs.delete(docId);
      const replaced = doc(docId);
      Y.applyUpdate(replaced, Y.encodeStateAsUpdate(fresh), REMOTE);
    },
    scopeOf: (docId) => places.get(docId) ?? null,
  };
  const client = new SyncClient({
    store,
    deviceId,
    backoff: { minMs: 20, maxMs: 200 },
    connect: (handlers) => {
      const ws = new WebSocket(`ws://127.0.0.1:${h.port}/api/sync/${workspaceId}`, {
        headers: { authorization: `Bearer ${h.token}` },
      });
      ws.binaryType = 'nodebuffer';
      ws.on('open', () => handlers.onOpen());
      ws.on('message', (data) => handlers.onMessage(data as Buffer));
      ws.on('close', (code, reason) => handlers.onClose(code, reason.toString()));
      ws.on('error', () => {});
      return { send: (data) => ws.send(data), close: () => ws.close() };
    },
  });
  return {
    client,
    doc,
    text: (id: string) => doc(id).getText('t').toString(),
    pending: () => outbox.length,
    scopes: () => scopes,
    /** Put a new doc in a scope (before its first change). */
    place: (docId: string, scope: string) => places.set(docId, scope),
  };
}
