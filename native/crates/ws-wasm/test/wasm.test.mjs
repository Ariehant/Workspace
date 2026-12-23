// The WASM build, run in Node (as the web app would run it in a browser):
//   cargo build -p ws-wasm --target wasm32-unknown-unknown --release
//   wasm-bindgen --target nodejs --out-dir target/ws-wasm-pkg \
//     target/wasm32-unknown-unknown/release/ws_wasm.wasm
//   WS_WASM_PKG=target/ws-wasm-pkg node --test crates/ws-wasm/test/*.test.mjs
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { test } from 'node:test';

const require = createRequire(import.meta.url);
const ws = require(join(resolve(process.env.WS_WASM_PKG ?? 'target/ws-wasm-pkg'), 'ws_wasm.js'));
const text = (b) => new TextDecoder().decode(b);
const bytes = (s) => new TextEncoder().encode(s);

test('two devices, an envelope, a sealed update', () => {
  const alice = ws.Device.generate();
  const bob = ws.Device.generate();
  assert.equal(alice.publicKeys.length, 64);
  assert.equal(alice.safetyCode.split(' ').length, 12);
  const again = ws.Device.fromSecret(alice.secret());
  assert.deepEqual(again.publicKeys, alice.publicKeys);
  again.free();

  const key = ws.ScopeKey.generate('team', 0);
  const envelope = ws.sealEnvelope(alice, bob.publicKeys, key);
  const opened = ws.openEnvelope(bob, envelope);
  assert.deepEqual(opened.sender, alice.publicKeys.subarray(0, 32));
  assert.throws(() => ws.openEnvelope(alice, envelope), /WS_WRONG_CONTEXT/);

  const ring = new ws.Keyring();
  ring.insert(opened.key);
  assert.equal(ring.size, 1);

  const sealed = ws.sealUpdate(alice, key, 'ws-1', 'doc-1', bytes('a Yjs update'));
  const header = ws.verifyUpdate('ws-1', 'doc-1', sealed);
  assert.equal(header.scope, 'team');
  assert.equal(header.epoch, 0);
  assert.equal(header.update, undefined);
  assert.deepEqual(header.author, alice.publicKeys.subarray(0, 32));
  assert.equal(text(ws.openUpdate(ring, 'ws-1', 'doc-1', sealed).update), 'a Yjs update');

  assert.throws(() => ws.verifyUpdate('ws-1', 'doc-2', sealed), /WS_BAD_SIGNATURE/);
  const tampered = sealed.slice();
  tampered[tampered.length >> 1] ^= 1;
  assert.throws(() => ws.openUpdate(ring, 'ws-1', 'doc-1', tampered));

  const next = key.rotate();
  assert.equal(next.epoch, 1);
  const newer = ws.sealUpdate(alice, next, 'ws-1', 'doc-1', bytes('after removal'));
  assert.throws(() => ws.openUpdate(ring, 'ws-1', 'doc-1', newer), /WS_NO_KEY/);

  assert.equal(ws.bundleCount(sealed), 1);
  assert.deepEqual(ws.bundleItem(sealed, 0), sealed);
  assert.throws(() => ws.bundleItem(sealed, 1), /WS_OUT_OF_RANGE/);
  assert.throws(() => ws.bundleCount(bytes('junk')), /WS_MALFORMED/);

  for (const o of [alice, bob, key, next, ring, opened]) o.free();
});

test('bad input throws, never crashes', () => {
  assert.throws(() => ws.ScopeKey.generate('', 0), /WS_MALFORMED/);
  assert.throws(() => ws.Device.fromSecret(new Uint8Array(3)), /WS_MALFORMED/);
  const freed = ws.Device.generate();
  freed.free();
  // Using a freed object is caught by the bindings, not undefined behaviour.
  assert.throws(() => freed.publicKeys);
  assert.equal(ws.isClientMessage(new Uint8Array([0xff, 0xff])), false);
  assert.equal(ws.isServerMessage(new Uint8Array(0)), false);
});

/** Pushes `data` through `push` in pieces of `size`, then `finish`. */
function streamed(data, size, push, finish) {
  const parts = [];
  for (let at = 0; at < data.length; at += size) parts.push(push(data.subarray(at, at + size)));
  parts.push(finish());
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

test('files: streamed sealing, keyed ids, wrapped keys', () => {
  const scope = ws.ScopeKey.generate('team', 0);
  const ring = new ws.Keyring();
  ring.insert(scope);
  const plain = new Uint8Array(2 * 65536 + 9).fill(3);
  plain.set(bytes('a marker'), 100);

  const hasher = new ws.FileIdHasher(scope);
  hasher.update(plain);
  const id = hasher.finish();
  assert.equal(id.length, 32);

  const fileKey = ws.FileKey.generate();
  const sealer = new ws.FileSealer(fileKey);
  const sealed = streamed(plain, 7000, (p) => sealer.push(p), () => sealer.finish());
  assert.equal(sealed.length, ws.sealedFileLength(plain.length));
  assert.equal(Buffer.from(sealed).includes('a marker'), false);

  const back = ws.FileKey.unwrap(ring, id, fileKey.wrap(scope, id));
  const opener = new ws.FileOpener(back);
  assert.deepEqual(streamed(sealed, 65553, (p) => opener.push(p), () => opener.finish()), plain);
  const cut = new ws.FileOpener(back);
  cut.push(sealed.subarray(0, sealed.length - 2));
  assert.throws(() => cut.finish(), /WS_DECRYPT/);
  assert.throws(() => ws.sealedFileLength(-1), /WS_OUT_OF_RANGE/);
});

test('keyring lookups, bundles and the recovery key', () => {
  const alice = ws.Device.generate();
  const key = ws.ScopeKey.generate('team', 0);
  const ring = new ws.Keyring();
  ring.insert(key);
  ring.insert(key.rotate());
  assert.equal(ring.current('team').epoch, 1);
  assert.equal(ring.get('team', 7), undefined);

  const a = ws.sealUpdate(alice, key, 'w', 'd', bytes('one'));
  const bundler = new ws.Bundler();
  bundler.push(a);
  bundler.push(a);
  const bundle = bundler.finish();
  assert.equal(ws.bundleCount(bundle), 2);
  assert.deepEqual(ws.bundleItem(bundle, 1), a);

  const recovery = ws.RecoveryKey.generate();
  const restored = ws.RecoveryKey.parse(recovery.reveal()).openKeyring(recovery.sealKeyring(ring));
  assert.equal(text(ws.openUpdate(restored, 'w', 'd', a).update), 'one');
  ring.removeScope('team');
  assert.equal(ring.size, 0);
  // No app lock in the browser build (WebCrypto wraps the device secret there).
  assert.equal(ws.lockWrap, undefined);
});
