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
