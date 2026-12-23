import { describe, expect, it } from 'vitest';

import { addonCandidates, addonError, loadAddon, resetAddonForTests } from './node';
import { errorCode, type SecureCore } from './types';
import { loadWasmNode } from './wasm';

const required = process.env.WORKSPACE_NATIVE === 'required';
const addon = loadAddon();
const wasm = loadWasmNode();

if (required) {
  it('the secure core was built (WORKSPACE_NATIVE=required)', () => {
    expect(addon, addonError() ?? '').not.toBeNull();
    expect(wasm).not.toBeNull();
  });
}

const enc = (s: string) => new TextEncoder().encode(s);
const dec = (b: Uint8Array) => new TextDecoder().decode(b);

function streamed(
  data: Uint8Array,
  size: number,
  s: { push(b: Uint8Array): Uint8Array; finish(): Uint8Array },
) {
  const parts: Uint8Array[] = [];
  for (let at = 0; at < data.length; at += size) parts.push(s.push(data.subarray(at, at + size)));
  parts.push(s.finish());
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

const cores: [string, SecureCore | null][] = [
  ['addon', addon],
  ['wasm', wasm],
];

for (const [name, core] of cores) {
  describe.skipIf(!core)(`the secure core (${name})`, () => {
    const ws = core!;

    it('says what it is', () => {
      expect(ws.kind).toBe(name);
    });

    it('hands a scope key to another device and seals updates only members open', () => {
      const ada = ws.Device.generate();
      const lin = ws.Device.generate();
      const key = ws.ScopeKey.generate('team-1', 0);
      const envelope = ws.sealEnvelope(ada, lin.publicKeys, key);
      const opened = ws.openEnvelope(lin, envelope);
      expect(Array.from(opened.sender)).toEqual(Array.from(ada.publicKeys.subarray(0, 32)));
      const ring = new ws.Keyring();
      ring.insert(opened.key);

      const sealed = ws.sealUpdate(ada, key, 'ws', 'doc', enc('hello'));
      expect(ws.verifyUpdate('ws', 'doc', sealed).epoch).toBe(0);
      expect(dec(ws.openUpdate(ring, 'ws', 'doc', sealed).update)).toBe('hello');
      const { header } = ws.openUpdate(ring, 'ws', 'doc', sealed);
      expect(header.scope).toBe(key.scope);
      expect(header.epoch).toBe(key.epoch);
      expect(Array.from(header.author)).toEqual(
        Array.from(ws.verifyUpdate('ws', 'doc', sealed).author),
      );
      // Moved to another doc: refused, with a code the app can act on.
      try {
        ws.verifyUpdate('ws', 'other', sealed);
        expect.unreachable();
      } catch (error) {
        expect(errorCode(error)).toBe('WS_BAD_SIGNATURE');
      }
      // A removed member keeps old keys but not the next epoch's.
      const next = key.rotate();
      const later = ws.sealUpdate(ada, next, 'ws', 'doc', enc('after'));
      expect(() => ws.openUpdate(ring, 'ws', 'doc', later)).toThrow(/WS_NO_KEY/);

      const bundler = new ws.Bundler();
      bundler.push(sealed);
      bundler.push(sealed);
      expect(ws.unbundle(bundler.finish())).toHaveLength(2);
    });

    it('streams files through without holding them, and wraps their keys', () => {
      const scope = ws.ScopeKey.generate('team-1', 3);
      const ring = new ws.Keyring();
      ring.insert(scope);
      const plain = new Uint8Array(200_000).map((_, i) => i % 251);
      const hasher = new ws.FileIdHasher(scope);
      hasher.update(plain);
      const id = hasher.finish();
      const fileKey = ws.FileKey.generate();
      const sealed = streamed(plain, 30_000, new ws.FileSealer(fileKey));
      expect(sealed.length).toBe(ws.sealedFileLength(plain.length));
      const back = ws.FileKey.unwrap(ring, id, fileKey.wrap(scope, id));
      const opened = streamed(sealed, 9_999, new ws.FileOpener(back));
      // Compared as bytes: toEqual walks 200 000 elements one by one, which alone took
      // seconds on a busy CI runner.
      expect(opened.length).toBe(plain.length);
      expect(Buffer.compare(opened, plain)).toBe(0);
    });

    it('restores a device and its keys from the recovery key', () => {
      const me = ws.Device.generate();
      const ring = new ws.Keyring();
      ring.insert(ws.ScopeKey.generate('team-1', 1));
      const recovery = ws.RecoveryKey.generate();
      const again = ws.RecoveryKey.parse(recovery.reveal());
      expect(
        Array.from(ws.Device.fromSecret(again.unwrap(recovery.wrap(me.secret()))).publicKeys),
      ).toEqual(Array.from(me.publicKeys));
      expect(again.openKeyring(recovery.sealKeyring(ring)).current('team-1')?.epoch).toBe(1);
    });

    it('checks sync protocol messages', () => {
      expect(ws.isClientMessage(new Uint8Array([0xff, 0xff]))).toBe(false);
      expect(ws.isServerMessage(new Uint8Array())).toBe(false);
    });
  });
}

describe.skipIf(!addon || !wasm)('the addon and WASM interoperate', () => {
  it('what the desktop seals, the browser opens, and back', () => {
    const a = addon!;
    const w = wasm!;
    // The same person on two devices: one desktop (addon), one browser (WASM).
    const desktop = a.Device.generate();
    const browser = w.Device.generate();
    const key = a.ScopeKey.generate('team-1', 0);
    const opened = w.openEnvelope(browser, a.sealEnvelope(desktop, browser.publicKeys, key));
    const ring = new w.Keyring();
    ring.insert(opened.key);
    const sealed = a.sealUpdate(desktop, key, 'ws', 'doc', enc('from the desktop'));
    expect(dec(w.openUpdate(ring, 'ws', 'doc', sealed).update)).toBe('from the desktop');

    const deskRing = new a.Keyring();
    deskRing.insert(key);
    const back = w.sealUpdate(browser, opened.key, 'ws', 'doc', enc('from the browser'));
    expect(dec(a.openUpdate(deskRing, 'ws', 'doc', back).update)).toBe('from the browser');
    expect(a.verifyUpdate('ws', 'doc', back).epoch).toBe(0);
  });
});

describe.skipIf(!addon)('the addon loader', () => {
  it('has the app lock, and caches what it loaded', () => {
    const a = addon!;
    const secret = a.Device.generate().secret();
    const blob = a.lockWrap(enc('pass phrase'), secret);
    expect(Array.from(a.lockUnwrap(enc('pass phrase'), blob))).toEqual(Array.from(secret));
    expect(loadAddon()).toBe(a);
  });
});

describe('without the secure core', () => {
  it('returns null and says why instead of throwing', () => {
    const saved = process.env.WORKSPACE_NATIVE_ADDON;
    try {
      resetAddonForTests();
      process.env.WORKSPACE_NATIVE_ADDON = '/nowhere/ws_node.node';
      expect(addonCandidates()[0]).toBe('/nowhere/ws_node.node');
      // The other candidates may exist (a built tree), so only check the error text when
      // nothing loads.
      const result = loadAddon();
      if (!result) expect(addonError()).toMatch(/nowhere.*missing/);
      expect(loadWasmNode('/nowhere')).toBeNull();
    } finally {
      if (saved === undefined) delete process.env.WORKSPACE_NATIVE_ADDON;
      else process.env.WORKSPACE_NATIVE_ADDON = saved;
      resetAddonForTests();
    }
  });
});
