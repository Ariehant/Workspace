import { describe, expect, it } from 'vitest';
import { E2eKeys, type E2eApi } from './e2e-keys';
import { loadAddon } from './node';
import type { SecureCore } from './types';
import { deviceFingerprint, verifyEnvelope } from './verify';
import { loadWasmNode } from './wasm';

const cores: [string, SecureCore | null][] = [
  ['addon', loadAddon()],
  ['wasm', loadWasmNode()],
];
const b64 = (b: Uint8Array) => Buffer.from(b).toString('base64');
const unb64 = (s: string) => new Uint8Array(Buffer.from(s, 'base64'));

/**
 * The server's key routes, in memory, with its main rules: envelopes for the current
 * epoch only, the first key by anyone (here) when nobody holds one, handed out only by a
 * holder, rotation from the current epoch.
 */
function fakeServer() {
  const devices = new Map<string, { publicKeys: Uint8Array; user: string }>();
  let made = 0;
  const epochs = new Map<string, number>([['s1', 1]]);
  const needs = new Set<string>();
  const envelopes = new Map<string, Map<number, Map<string, string>>>(); // scope -> epoch -> device -> envelope
  const byKey = (publicKeys: Uint8Array) =>
    [...devices].find(([, d]) => Buffer.from(d.publicKeys).equals(Buffer.from(publicKeys)))?.[0];
  const holders = (scope: string, epoch: number) => envelopes.get(scope)?.get(epoch) ?? new Map();
  const put = (scope: string, epoch: number, list: { deviceId: string; envelope: string }[]) => {
    if (!envelopes.has(scope)) envelopes.set(scope, new Map());
    const at = envelopes.get(scope)!;
    if (!at.has(epoch)) at.set(epoch, new Map());
    for (const e of list)
      if (!at.get(epoch)!.has(e.deviceId)) at.get(epoch)!.set(e.deviceId, e.envelope);
  };
  const senderOf = (list: { envelope: string }[]) => {
    const header = verifyEnvelope(unb64(list[0]!.envelope));
    return [...devices].find(([, d]) =>
      Buffer.from(d.publicKeys.subarray(0, 32)).equals(Buffer.from(header!.sender)),
    )?.[0];
  };
  const api = (user: string): E2eApi => ({
    async request<T>(method: string, path: string, body?: unknown) {
      const reply = (status: number, b: unknown = {}) => ({ status, body: b as T });
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const b = body as Record<string, any>;
      if (method === 'POST' && path === '/api/devices') {
        const publicKeys = unb64(b.publicKeys);
        const id = byKey(publicKeys) ?? `dev-${++made}`;
        devices.set(id, { publicKeys, user });
        return reply(201, { device: { id } });
      }
      const m =
        /^\/api\/workspaces\/ws\/scopes\/(\w+)\/(keys|pending-devices|rotate)(?:\?device=(.+))?$/.exec(
          path,
        );
      if (!m) return reply(404);
      const [, scope, what, device] = m as unknown as [string, string, string, string | undefined];
      const epoch = epochs.get(scope)!;
      if (what === 'keys' && method === 'GET') {
        const list = [...(envelopes.get(scope) ?? [])].flatMap(([e, at]) =>
          at.has(device!) ? [{ epoch: e, envelope: at.get(device!)! }] : [],
        );
        return reply(200, { epoch, needsRotation: needs.has(scope), envelopes: list });
      }
      if (what === 'keys') {
        if (b.epoch > epoch) return reply(409);
        const sender = senderOf(b.envelopes);
        const h = holders(scope, b.epoch);
        if (h.size > 0 && !h.has(sender!)) return reply(403);
        for (const e of b.envelopes as { deviceId: string; envelope: string }[]) {
          const header = verifyEnvelope(unb64(e.envelope))!;
          if (
            !Buffer.from(header.recipient).equals(
              Buffer.from(deviceFingerprint(devices.get(e.deviceId)!.publicKeys)),
            )
          ) {
            return reply(400);
          }
        }
        put(scope, b.epoch, b.envelopes);
        return reply(200, { added: 1 });
      }
      if (what === 'pending-devices') {
        const h = holders(scope, epoch);
        return reply(200, {
          epoch,
          devices: [...devices]
            .filter(([id]) => !h.has(id))
            .map(([id, d]) => ({ id, publicKeys: b64(d.publicKeys) })),
        });
      }
      if (b.from !== epoch) return reply(409);
      epochs.set(scope, epoch + 1);
      needs.delete(scope);
      put(scope, epoch + 1, b.envelopes);
      return reply(200, { epoch: epoch + 1 });
    },
  });
  return { api, needs, devices, epochs };
}

const scopes = (role: string) => [
  { id: 's1', role, flags: 1 },
  { id: 'plain', role: 'edit' },
];

for (const [name, core] of cores) {
  describe.skipIf(!core)(`E2eKeys (${name})`, () => {
    it('makes the first key, hands it to a teammate, and both read what the other seals', async () => {
      const c = core!;
      const server = fakeServer();
      const ada = new E2eKeys(c, c.Device.generate(), 'ws', server.api('ada'), { name: 'Ada' });
      const lin = new E2eKeys(c, c.Device.generate(), 'ws', server.api('lin'), { name: 'Lin' });
      await lin.refresh(scopes('edit'));
      expect(lin.waiting(scopes('edit'))).toEqual(['s1']);
      expect(lin.seal('page', 's1', Uint8Array.of(1))).toBeNull();

      // Ada (full access) makes the key, and hands it to Lin's device, waiting.
      await ada.refresh(scopes('full'));
      expect(ada.canSeal('s1')).toBe(true);
      await lin.refresh(scopes('edit'));
      expect(lin.canSeal('s1')).toBe(true);

      const sealed = ada.seal('page', 's1', Uint8Array.of(7, 7))!;
      expect(lin.isBundle(sealed)).toBe(false); // one sealed update, not a bundle
      expect(lin.isBundle(Uint8Array.of(0xb1, 0, 0))).toBe(false);
      const bundle = new c.Bundler();
      bundle.push(sealed);
      bundle.push(lin.seal('page', 's1', Uint8Array.of(8))!);
      const both = bundle.finish();
      expect(lin.isBundle(both)).toBe(true);
      const opened = lin.open('page', both);
      expect(opened).toEqual({
        updates: [Uint8Array.of(7, 7), Uint8Array.of(8)],
        locked: [],
        broken: 0,
        scope: 's1',
      });
      // Bound to its doc: under another doc id it's refused.
      expect(lin.open('other', sealed).broken).toBe(1);
    });

    it('rotates when asked (full access), and a device without the new key is locked out of new writes', async () => {
      const c = core!;
      const server = fakeServer();
      const ada = new E2eKeys(c, c.Device.generate(), 'ws', server.api('ada'), { name: 'Ada' });
      const lin = new E2eKeys(c, c.Device.generate(), 'ws', server.api('lin'), { name: 'Lin' });
      await lin.refresh(scopes('edit'));
      await ada.refresh(scopes('full'));
      await lin.refresh(scopes('edit'));
      const before = ada.seal('page', 's1', Uint8Array.of(1))!;
      // Lin is removed (the server drops his device from the readers here by forgetting it).
      const linId = [...server.devices].find(([, d]) => d.user === 'lin')![0];
      server.devices.delete(linId);
      server.needs.add('s1');
      await ada.refresh(scopes('full'));
      expect(server.epochs.get('s1')).toBe(2);
      const after = ada.seal('page', 's1', Uint8Array.of(2))!;
      // Lin still reads the old, not the new.
      expect(lin.open('page', before).updates).toHaveLength(1);
      expect(lin.open('page', after)).toMatchObject({ updates: [], locked: [after], scope: 's1' });
      expect(ada.keysOf('s1').map((k) => k.epoch)).toEqual([2, 1]);
      expect(ada.currentKey('s1')?.epoch).toBe(2);
      // Ada reads both (she has both keys).
      expect(ada.open('page', after).updates).toEqual([Uint8Array.of(2)]);
      expect(ada.open('page', before).updates).toEqual([Uint8Array.of(1)]);
      // Mo joins after: he gets both keys, and reads what was written before he came.
      const mo = new E2eKeys(c, c.Device.generate(), 'ws', server.api('mo'), { name: 'Mo' });
      await mo.refresh(scopes('edit'));
      await ada.refresh(scopes('full'));
      await mo.refresh(scopes('edit'));
      expect(mo.open('page', before).updates).toEqual([Uint8Array.of(1)]);
      expect(mo.open('page', after).updates).toEqual([Uint8Array.of(2)]);
    });

    it('forgets scopes it no longer has', async () => {
      const c = core!;
      const server = fakeServer();
      const ada = new E2eKeys(c, c.Device.generate(), 'ws', server.api('ada'), { name: 'Ada' });
      await ada.refresh(scopes('full'));
      expect(ada.canSeal('s1')).toBe(true);
      await ada.refresh([]);
      expect(ada.canSeal('s1')).toBe(false);
      expect(ada.ring.size).toBe(0);
    });
  });
}
