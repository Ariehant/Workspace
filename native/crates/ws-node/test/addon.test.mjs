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

/** Pushes `bytes` through `push` in pieces of `size`, then `finish`. */
function streamed(bytes, size, push, finish) {
  const out = [];
  for (let at = 0; at < bytes.length; at += size) out.push(push(bytes.subarray(at, at + size)));
  out.push(finish());
  return Buffer.concat(out);
}

test('files: streamed sealing, keyed ids, wrapped keys', () => {
  const scope = ws.ScopeKey.generate('team', 0);
  const ring = new ws.Keyring();
  ring.insert(scope);
  const plain = Buffer.alloc(3 * 65536 + 123, 7);
  plain.write('a marker');

  const hasher = new ws.FileIdHasher(scope);
  hasher.update(plain.subarray(0, 1000));
  hasher.update(plain.subarray(1000));
  const id = hasher.finish();
  assert.equal(id.length, 32);
  const again = new ws.FileIdHasher(scope);
  again.update(plain);
  assert.deepEqual(again.finish(), id);

  const fileKey = ws.FileKey.generate();
  const sealer = new ws.FileSealer(fileKey);
  const sealed = streamed(plain, 10_000, (p) => sealer.push(p), () => sealer.finish());
  assert.equal(sealed.length, ws.sealedFileLength(plain.length));
  assert.equal(sealed.includes('a marker'), false);
  assert.throws(() => sealer.finish(), /WS_FINISHED/);

  const wrapped = fileKey.wrap(scope, id);
  const back = ws.FileKey.unwrap(ring, id, wrapped);
  const opener = new ws.FileOpener(back);
  assert.deepEqual(
    streamed(sealed, 4096, (p) => opener.push(p), () => opener.finish()),
    plain,
  );
  // Bound to the id, and cut-short files fail.
  assert.throws(() => ws.FileKey.unwrap(ring, Buffer.alloc(32), wrapped), /WS_DECRYPT/);
  const cut = new ws.FileOpener(back);
  cut.push(sealed.subarray(0, sealed.length - 1));
  assert.throws(() => cut.finish(), /WS_DECRYPT/);
  assert.throws(() => ws.FileKey.unwrap(ring, Buffer.alloc(3), wrapped), /WS_MALFORMED/);
});

test('keyring lookups and bundles', () => {
  const alice = ws.Device.generate();
  const key = ws.ScopeKey.generate('team', 0);
  const next = key.rotate();
  const ring = new ws.Keyring();
  ring.insert(key);
  ring.insert(next);
  assert.equal(ring.current('team').epoch, 1);
  assert.equal(ring.get('team', 0).epoch, 0);
  assert.equal(ring.get('team', 9), null);
  assert.equal(ring.current('other'), null);

  const a = ws.sealUpdate(alice, key, 'w', 'd', Buffer.from('one'));
  const b = ws.sealUpdate(alice, ring.current('team'), 'w', 'd', Buffer.from('two'));
  const bundler = new ws.Bundler();
  bundler.push(a);
  bundler.push(b);
  const bundle = bundler.finish();
  assert.deepEqual(ws.unbundle(bundle), [a, b]);
  assert.deepEqual(
    ws.unbundle(bundle).map((s) => ws.openUpdate(ring, 'w', 'd', s).update.toString()),
    ['one', 'two'],
  );

  ring.removeScope('team');
  assert.equal(ring.size, 0);
});

test('the recovery key restores a device secret and its keyring; the app lock wraps a secret', () => {
  const device = ws.Device.generate();
  const ring = new ws.Keyring();
  const key = ws.ScopeKey.generate('team', 4);
  ring.insert(key);

  const recovery = ws.RecoveryKey.generate();
  const typed = recovery.reveal().toLowerCase();
  const parsed = ws.RecoveryKey.parse(typed);
  const secret = parsed.unwrap(recovery.wrap(device.secret()));
  assert.deepEqual(ws.Device.fromSecret(secret).publicKeys, device.publicKeys);

  const restored = parsed.openKeyring(recovery.sealKeyring(ring));
  assert.equal(restored.current('team').epoch, 4);
  const sealed = ws.sealUpdate(device, key, 'w', 'd', Buffer.from('kept'));
  assert.equal(ws.openUpdate(restored, 'w', 'd', sealed).update.toString(), 'kept');
  assert.throws(() => ws.RecoveryKey.generate().openKeyring(recovery.sealKeyring(ring)), /WS_DECRYPT/);
  assert.throws(() => ws.RecoveryKey.parse('not a key'), /WS_MALFORMED/);

  const locked = ws.lockWrap(Buffer.from('correct horse'), device.secret());
  assert.deepEqual(ws.lockUnwrap(Buffer.from('correct horse'), locked), device.secret());
  assert.throws(() => ws.lockUnwrap(Buffer.from('wrong'), locked), /WS_DECRYPT/);
});
