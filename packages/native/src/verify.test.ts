import { describe, expect, it } from 'vitest';
import { loadAddon } from './node';
import { testEnvelope, testSealedUpdate, testSigner } from './testing';
import type { SecureCore } from './types';
import { deviceFingerprint, safetyCode, verifyEnvelope, verifySealedUpdate } from './verify';
import { loadWasmNode } from './wasm';

const cores: [string, SecureCore | null][] = [
  ['addon', loadAddon()],
  ['wasm', loadWasmNode()],
];
const enc = (s: string) => new TextEncoder().encode(s);

for (const [name, core] of cores) {
  describe.skipIf(!core)(`the server's checks agree with the core (${name})`, () => {
    it('verifies sealed updates bound to their workspace and doc, and nothing else', () => {
      const c = core!;
      const ada = c.Device.generate();
      const key = c.ScopeKey.generate('scope-1', 4);
      const sealed = c.sealUpdate(ada, key, 'ws-1', 'doc-1', enc('hello'));
      const header = verifySealedUpdate('ws-1', 'doc-1', sealed);
      expect(header).toEqual({
        scope: 'scope-1',
        epoch: 4,
        author: Uint8Array.from(ada.publicKeys.subarray(0, 32)),
      });
      expect(c.verifyUpdate('ws-1', 'doc-1', sealed).epoch).toBe(4);
      // Moved to another doc or workspace, or changed anywhere: refused, by both.
      expect(verifySealedUpdate('ws-1', 'doc-2', sealed)).toBeNull();
      expect(verifySealedUpdate('ws-2', 'doc-1', sealed)).toBeNull();
      for (const at of [0, 3, 20, sealed.length - 70, sealed.length - 1]) {
        const bad = Uint8Array.from(sealed);
        bad[at]! ^= 1;
        expect(verifySealedUpdate('ws-1', 'doc-1', bad)).toBeNull();
        expect(() => c.verifyUpdate('ws-1', 'doc-1', bad)).toThrow();
      }
      expect(verifySealedUpdate('ws-1', 'doc-1', sealed.subarray(0, 50))).toBeNull();
      expect(verifySealedUpdate('ws-1', 'doc-1', new Uint8Array(0))).toBeNull();
      expect(verifySealedUpdate('', 'doc-1', sealed)).toBeNull();
      // A plain Yjs update isn't one.
      expect(
        verifySealedUpdate('ws-1', 'doc-1', Uint8Array.from([1, 1, 5, 0, 4, 1, 1, 116, 1, 104, 0])),
      ).toBeNull();
    });

    it('verifies envelopes and names their recipient by fingerprint', () => {
      const c = core!;
      const ada = c.Device.generate();
      const lin = c.Device.generate();
      const key = c.ScopeKey.generate('scope-1', 2);
      const envelope = c.sealEnvelope(ada, lin.publicKeys, key);
      expect(verifyEnvelope(envelope)).toEqual({
        scope: 'scope-1',
        epoch: 2,
        recipient: deviceFingerprint(lin.publicKeys),
        sender: Uint8Array.from(ada.publicKeys.subarray(0, 32)),
      });
      const bad = Uint8Array.from(envelope);
      bad[10]! ^= 1;
      expect(verifyEnvelope(bad)).toBeNull();
      expect(verifyEnvelope(envelope.subarray(1))).toBeNull();
      expect(verifyEnvelope(Uint8Array.from([...envelope, 0]))).toBeNull();
      expect(Uint8Array.from(c.openEnvelope(lin, envelope).sender)).toEqual(
        Uint8Array.from(ada.publicKeys.subarray(0, 32)),
      );
    });

    it('computes the same safety code', () => {
      const ada = core!.Device.generate();
      expect(safetyCode(ada.publicKeys)).toBe(ada.safetyCode);
      expect(safetyCode(ada.publicKeys)).toMatch(/^(\d{5} ){11}\d{5}$/);
    });
  });
}

describe('test signers (for the server’s tests) make what the checks take', () => {
  it('sealed updates and envelopes verify, here and in the core', () => {
    const ada = testSigner();
    const sealed = testSealedUpdate(ada, 'ws-1', 'doc-1', 'scope-1', 3);
    expect(verifySealedUpdate('ws-1', 'doc-1', sealed)).toEqual({
      scope: 'scope-1',
      epoch: 3,
      author: ada.signKey,
    });
    expect(verifySealedUpdate('ws-1', 'doc-2', sealed)).toBeNull();
    const lin = testSigner();
    const envelope = testEnvelope(ada, lin.publicKeys, 'scope-1', 3);
    expect(verifyEnvelope(envelope)?.recipient).toEqual(deviceFingerprint(lin.publicKeys));
    for (const [, core] of cores) {
      if (!core) continue;
      expect(core.verifyUpdate('ws-1', 'doc-1', sealed).epoch).toBe(3);
    }
  });
});
