// The Node addon, as the desktop or hub would use it. Build it and point WS_NODE_ADDON at it:
//   cargo build -p ws-node --release
//   cp target/release/libws_node.so target/release/ws_node.node
//   WS_NODE_ADDON=target/release/ws_node.node node --test crates/ws-node/test/*.test.mjs
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { test } from 'node:test';

const require = createRequire(import.meta.url);
const ws = require(resolve(process.env.WS_NODE_ADDON ?? 'target/debug/ws_node.node'));

test('two devices, an envelope, a sealed update', () => {
  const alice = ws.Device.generate();
  const bob = ws.Device.generate();
  assert.equal(alice.publicKeys.length, 64);
  assert.equal(alice.safetyCode.split(' ').length, 12);

  const again = ws.Device.fromSecret(alice.secret());
  assert.deepEqual(again.publicKeys, alice.publicKeys);

  const key = ws.ScopeKey.generate('team', 0);
  assert.equal(key.scope, 'team');
  assert.equal(key.epoch, 0);
  const envelope = ws.sealEnvelope(alice, bob.publicKeys, key);
  const opened = ws.openEnvelope(bob, envelope);
  assert.deepEqual(opened.sender, alice.publicKeys.subarray(0, 32));
  assert.throws(() => ws.openEnvelope(alice, envelope), /^Error: WS_WRONG_CONTEXT/);

  const ring = new ws.Keyring();
  ring.insert(opened.key);
  assert.equal(ring.size, 1);

  const sealed = ws.sealUpdate(alice, key, 'ws-1', 'doc-1', Buffer.from('a Yjs update'));
  const header = ws.verifyUpdate('ws-1', 'doc-1', sealed);
  assert.equal(header.scope, 'team');
  assert.equal(header.epoch, 0);
  assert.deepEqual(header.author, alice.publicKeys.subarray(0, 32));
  const { update } = ws.openUpdate(ring, 'ws-1', 'doc-1', sealed);
  assert.equal(update.toString(), 'a Yjs update');

  assert.throws(() => ws.verifyUpdate('ws-1', 'doc-2', sealed), /WS_BAD_SIGNATURE/);
  const tampered = Buffer.from(sealed);
  tampered[tampered.length >> 1] ^= 1;
  assert.throws(() => ws.openUpdate(ring, 'ws-1', 'doc-1', tampered));

  const next = key.rotate();
  assert.equal(next.epoch, 1);
  const newer = ws.sealUpdate(alice, next, 'ws-1', 'doc-1', Buffer.from('after removal'));
  assert.throws(() => ws.openUpdate(ring, 'ws-1', 'doc-1', newer), /WS_NO_KEY/);

  assert.deepEqual(ws.unbundle(sealed), [sealed]);
  assert.throws(() => ws.unbundle(Buffer.from('junk')), /WS_MALFORMED/);
});

test('bad input throws, never crashes', () => {
  assert.throws(() => ws.ScopeKey.generate('', 0), /WS_MALFORMED/);
  assert.throws(() => ws.Device.fromSecret(Buffer.alloc(3)), /WS_MALFORMED/);
  assert.throws(() => ws.sealEnvelope(ws.Device.generate(), Buffer.alloc(10), ws.ScopeKey.generate('s', 0)));
  // Wrong types are caught at the boundary.
  assert.throws(() => ws.sealUpdate({}, {}, 'w', 'd', Buffer.alloc(0)));
  assert.throws(() => ws.verifyUpdate('w', 'd', 'not a buffer'));
  assert.equal(ws.isClientMessage(Buffer.from([0xff, 0xff])), false);
  assert.equal(ws.isServerMessage(Buffer.alloc(0)), false);
  // Scope keys have no way out except an envelope.
  const key = ws.ScopeKey.generate('s', 0);
  assert.deepEqual(Object.keys(Object.getOwnPropertyDescriptors(Object.getPrototypeOf(key))).sort(), [
    'constructor',
    'epoch',
    'rotate',
    'scope',
  ]);
});
