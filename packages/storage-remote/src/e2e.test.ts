import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import { PgStore, SealedMismatchError } from './store';
import { createTestDatabase } from './testing';

let store: PgStore;
beforeAll(async () => {
  store = new PgStore(await createTestDatabase(inject('pgUrl')));
  await store.migrate();
});
afterAll(() => store.close());

let n = 0;
const user = async (name: string) =>
  (await store.accounts.createUser({
    email: `${name.toLowerCase()}${++n}@e2e.io`,
    name,
    passwordHash: null,
  }))!;

async function setup() {
  const ada = await user('Ada');
  const team = await store.createWorkspace('Lab', ada.id);
  const sealed = await store.scopes.create({
    workspaceId: team.id,
    kind: 'teamspace',
    name: 'Sealed',
    encrypted: true,
    access: [{ principal: `user:${ada.id}`, role: 'full' }],
  });
  const plain = await store.scopes.create({
    workspaceId: team.id,
    kind: 'teamspace',
    name: 'Plain',
    access: [{ principal: `user:${ada.id}`, role: 'full' }],
  });
  await store.scopes.place(team.id, 'secret-page', sealed.id);
  await store.scopes.place(team.id, 'open-page', plain.id);
  return { ada, team, sealed, plain };
}

const bytes = (text: string) => new TextEncoder().encode(text);

describe('encrypted scopes in the store', () => {
  it('keeps sealed updates apart: only the sync log has them, nothing that reads docs does', async () => {
    const { team, sealed } = await setup();
    expect(sealed).toMatchObject({ encrypted: true, epoch: 1, needsRotation: false });
    const seqs = await store.appendUpdates(team.id, [
      { docId: 'open-page', data: bytes('plain') },
      { docId: 'secret-page', data: bytes('SEALED-1'), sealedEpoch: 1, deviceId: 'd1' },
      { docId: 'secret-page', data: bytes('SEALED-2'), sealedEpoch: 1 },
    ]);
    expect(seqs).toHaveLength(3);
    // The log the sync hub reads has everything, in order, the sealed rows marked.
    const log = await store.logSince(team.id, 0);
    const ours = log.filter((r) => r.docId === 'open-page' || r.docId === 'secret-page');
    expect(ours.map((r) => [r.docId, r.sealed ?? false])).toEqual([
      ['open-page', false],
      ['secret-page', true],
      ['secret-page', true],
    ]);
    expect(ours.map((r) => r.seq)).toEqual(seqs);
    // What every other reader uses never sees them.
    const plainLog = await store.updatesSince(team.id, 0);
    expect(plainLog.some((r) => r.docId === 'secret-page')).toBe(false);
    expect(await store.docState(team.id, 'secret-page')).toBeNull();
    expect(await store.docIdsWithPrefix(team.id, 'secret')).toEqual([]);
    expect(await store.docsToCompact(team.id, 0)).not.toContain('secret-page');
    expect(
      (await store.sealedRows(team.id, 'secret-page')).map((b) => new TextDecoder().decode(b)),
    ).toEqual(['SEALED-1', 'SEALED-2']);
    // And the log pages through both tables together.
    const first = await store.logSince(team.id, 0, 1);
    const second = await store.logSince(team.id, first[0]!.seq, 1);
    expect(second[0]!.seq).toBeGreaterThan(first[0]!.seq);
  });

  it('refuses plain updates for an encrypted scope’s doc, and sealed ones anywhere else', async () => {
    const { team } = await setup();
    await expect(
      store.appendUpdates(team.id, [{ docId: 'secret-page', data: bytes('oops') }]),
    ).rejects.toThrow(SealedMismatchError);
    await expect(
      store.appendUpdates(team.id, [{ docId: 'open-page', data: bytes('x'), sealedEpoch: 1 }]),
    ).rejects.toThrow(SealedMismatchError);
    // A doc nowhere yet can't take sealed bytes (it's placed first, in its scope).
    await expect(
      store.appendUpdates(team.id, [{ docId: 'unplaced', data: bytes('x'), sealedEpoch: 1 }]),
    ).rejects.toThrow(SealedMismatchError);
    // A refused batch stores nothing, and takes no seq.
    const before = await store.latestSeq(team.id);
    await expect(
      store.appendUpdates(team.id, [
        { docId: 'open-page', data: bytes('fine') },
        { docId: 'secret-page', data: bytes('plain!') },
      ]),
    ).rejects.toThrow(SealedMismatchError);
    expect(await store.latestSeq(team.id)).toBe(before);
    expect(await store.sealedRows(team.id, 'secret-page')).toEqual([]);
  });

  it('refuses updates sealed under an old epoch once someone rotated', async () => {
    const { ada, team, sealed } = await setup();
    const { device } = await store.e2e.addDevice(ada.id, randomBytes(64), 'Laptop');
    expect(
      await store.e2e.putEnvelopes(sealed.id, 1, [
        { deviceId: device.id, envelope: bytes('env-1') },
      ]),
    ).toBe(1);
    // Handed over once: a second envelope for the same device and epoch is ignored.
    expect(
      await store.e2e.putEnvelopes(sealed.id, 1, [
        { deviceId: device.id, envelope: bytes('other') },
      ]),
    ).toBe(0);
    await store.appendUpdates(team.id, [
      { docId: 'secret-page', data: bytes('e1'), sealedEpoch: 1 },
    ]);

    expect(await store.e2e.markRotation([sealed.id])).toEqual([sealed.id]);
    expect(
      await store.e2e.rotate(sealed.id, 1, [{ deviceId: device.id, envelope: bytes('env-2') }]),
    ).toBe(true);
    // Someone else rotating from the same epoch loses.
    expect(await store.e2e.rotate(sealed.id, 1, [])).toBe(false);
    const now = (await store.scopes.model(team.id)).scopes.find((s) => s.id === sealed.id)!;
    expect(now).toMatchObject({ epoch: 2, needsRotation: false });
    await expect(
      store.appendUpdates(team.id, [{ docId: 'secret-page', data: bytes('late'), sealedEpoch: 1 }]),
    ).rejects.toThrow(/epoch 1, not 2/);
    await store.appendUpdates(team.id, [
      { docId: 'secret-page', data: bytes('e2'), sealedEpoch: 2 },
    ]);
    expect((await store.e2e.envelopesFor(sealed.id, device.id)).map((e) => e.epoch)).toEqual([
      1, 2,
    ]);
    // Envelopes for an epoch that isn't current are refused.
    expect(
      await store.e2e.putEnvelopes(sealed.id, 1, [{ deviceId: device.id, envelope: bytes('x') }]),
    ).toBe(0);
  });

  it('lets a member compact a sealed doc with a snapshot of the current epoch', async () => {
    const { team } = await setup();
    await store.appendUpdates(team.id, [
      { docId: 'secret-page', data: bytes('a'), sealedEpoch: 1 },
      { docId: 'secret-page', data: bytes('b'), sealedEpoch: 1 },
    ]);
    const { count, last } = await store.sealedCount(team.id, 'secret-page');
    expect(count).toBe(2);
    await store.appendUpdates(team.id, [
      { docId: 'secret-page', data: bytes('c'), sealedEpoch: 1 },
    ]);
    const seq = await store.compactSealed(team.id, 'secret-page', last, {
      docId: 'secret-page',
      data: bytes('ab'),
      sealedEpoch: 1,
    });
    expect(seq).toBeGreaterThan(last);
    expect(
      (await store.sealedRows(team.id, 'secret-page')).map((b) => new TextDecoder().decode(b)),
    ).toEqual(['c', 'ab']);
    await expect(
      store.compactSealed(team.id, 'open-page', seq!, {
        docId: 'open-page',
        data: bytes('x'),
        sealedEpoch: 1,
      }),
    ).rejects.toThrow(SealedMismatchError);
  });

  it('won’t move pages into or out of an encrypted teamspace', async () => {
    const { team, sealed, plain } = await setup();
    await expect(store.scopes.move(team.id, ['open-page'], plain.id, sealed.id, 1)).rejects.toThrow(
      /encrypted/,
    );
    await expect(
      store.scopes.move(team.id, ['secret-page'], sealed.id, plain.id, 1),
    ).rejects.toThrow(/encrypted/);
    await expect(
      store.scopes.create({
        workspaceId: team.id,
        kind: 'shared',
        name: 'x',
        encrypted: true,
        access: [],
      }),
    ).rejects.toThrow(/teamspace/);
  });

  it('registers devices once, and revoking one asks its scopes for a new key', async () => {
    const { ada, team, sealed } = await setup();
    const keys = randomBytes(64);
    const first = await store.e2e.addDevice(ada.id, keys, 'Laptop');
    const again = await store.e2e.addDevice(ada.id, keys, 'Laptop');
    expect(first.created).toBe(true);
    expect(again).toEqual({ device: first.device, created: false });
    expect(first.device.signKey).toEqual(new Uint8Array(keys.subarray(0, 32)));
    const lin = await user('Lin');
    await expect(store.e2e.addDevice(lin.id, keys, 'Stolen')).rejects.toThrow(/another device/);

    await store.e2e.putEnvelopes(sealed.id, 1, [
      { deviceId: first.device.id, envelope: bytes('env') },
    ]);
    expect(await store.e2e.revokeDevice(lin.id, first.device.id)).toBeNull(); // not hers
    expect(await store.e2e.revokeDevice(ada.id, first.device.id)).toEqual([
      { workspaceId: team.id, scopeId: sealed.id },
    ]);
    expect(await store.e2e.envelopesFor(sealed.id, first.device.id)).toEqual([]);
    expect((await store.e2e.device(first.device.id))!.revokedAt).not.toBeNull();
    expect(await store.e2e.liveDevicesOf([ada.id])).toEqual([]);
    expect(
      (await store.scopes.model(team.id)).scopes.find((s) => s.id === sealed.id)!.needsRotation,
    ).toBe(true);
  });

  it('keeps a recovery backup and the scope of each sealed attachment', async () => {
    const { ada, team, sealed, plain } = await setup();
    expect(await store.e2e.backup(ada.id)).toBeNull();
    await store.e2e.setBackup(ada.id, bytes('blob-1'));
    await store.e2e.setBackup(ada.id, bytes('blob-2'));
    expect(new TextDecoder().decode((await store.e2e.backup(ada.id))!)).toBe('blob-2');
    await store.e2e.setBackup(ada.id, null);
    expect(await store.e2e.backup(ada.id)).toBeNull();

    const id = 'e2e-' + 'a'.repeat(64);
    expect(await store.e2e.addScopeFile(team.id, id, sealed.id, ada.id)).toBe(sealed.id);
    // The first upload decides; a later one can't move the file to another scope.
    expect(await store.e2e.addScopeFile(team.id, id, plain.id, ada.id)).toBe(sealed.id);
    expect(await store.e2e.scopeOfFile(team.id, id)).toBe(sealed.id);
    expect(await store.e2e.scopeOfFile(team.id, 'e2e-none')).toBeNull();
  });
});
