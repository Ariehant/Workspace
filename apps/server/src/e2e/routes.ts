/**
 * Encrypted teamspaces over HTTP. The server keeps public keys and sealed bytes only; it
 * checks signatures (who made an envelope, a snapshot) and who may have what, and can't
 * open any of it. Binary values travel as base64.
 *
 * - `POST /api/devices` (`publicKeys`, `name`): register this device (the same keys again
 *   give the same device). Your other devices are told, with its safety code to compare.
 * - `GET /api/devices`, `DELETE /api/devices/:deviceId`: yours; revoking one makes every
 *   encrypted scope it held a key for need a new key.
 * - `GET …/scopes/:scopeId/keys?device=`: your device's envelopes, the current epoch, and
 *   whether a new key is needed.
 * - `POST …/scopes/:scopeId/keys` (`epoch`, `envelopes`): hand a key (the current one, or an
 *   earlier one for what was written before) to devices of people who may read the scope,
 *   made by a device of yours that has it.
 * - `GET …/scopes/:scopeId/pending-devices`: devices of readers still without the current key.
 * - `POST …/scopes/:scopeId/rotate` (`from`, `envelopes`): the next key (full access).
 * - `POST …/docs/:docId/compact` (`upTo`, `snapshot`): replace a sealed doc's updates up to
 *   `upTo` with a member's sealed merge of them.
 * - `GET`/`PUT`/`DELETE /api/key-backup`: your keyring sealed by your recovery key.
 */
import { MAX_KEY_BACKUP_BYTES, DeviceLimitError, type E2eDevice } from '@workspace/storage-remote';
import {
  deviceFingerprint,
  safetyCode,
  verifyEnvelope,
  verifySealedUpdate,
} from '@workspace/native/verify';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { atLeast } from '../access/roles';
import type { WorkspaceAccess } from '../access/service';
import { fail, requireUser } from '../auth/context';
import type { ServerContext } from '../context';
import { E2eKeys } from './keys';

const uuid = { type: 'string', format: 'uuid' } as const;
const b64 = (max: number) =>
  ({
    type: 'string',
    maxLength: Math.ceil(max / 3) * 4,
    pattern: '^[A-Za-z0-9+/]*={0,2}$',
  }) as const;
const MAX_ENVELOPE_BYTES = 512;
const MAX_ENVELOPES = 500;
const envelopes = {
  type: 'array',
  maxItems: MAX_ENVELOPES,
  items: {
    type: 'object',
    required: ['deviceId', 'envelope'],
    properties: { deviceId: uuid, envelope: b64(MAX_ENVELOPE_BYTES) },
  },
} as const;

type Handout = { deviceId: string; envelope: string };
type Params = { id: string; scopeId: string; deviceId: string; docId: string };

const bytes = (base64: string) => new Uint8Array(Buffer.from(base64, 'base64'));
const base64 = (data: Uint8Array) => Buffer.from(data).toString('base64');
const same = (a: Uint8Array, b: Uint8Array) => Buffer.from(a).equals(Buffer.from(b));

const view = (d: E2eDevice) => ({
  id: d.id,
  name: d.name,
  publicKeys: base64(d.publicKeys),
  safetyCode: safetyCode(d.publicKeys),
  createdAt: d.createdAt,
  revokedAt: d.revokedAt,
});

export function e2eRoutes(app: FastifyInstance, ctx: ServerContext): E2eKeys {
  const signedIn = requireUser(ctx);
  const { store } = ctx;
  const keys = new E2eKeys(ctx);
  ctx.access.setAfterChange((workspaceId) => keys.accessChanged(workspaceId));

  /** Tell a person's connections, in every workspace of theirs. */
  async function tellUser(userId: string, signal: Parameters<E2eKeys['signal']>[2]) {
    for (const w of await store.workspacesOf(userId)) keys.signal(w.id, [userId], signal);
  }

  /** The caller's live device with these signing keys, or null. */
  async function ownDevice(userId: string, signKey: Uint8Array): Promise<E2eDevice | null> {
    const device = await store.e2e.deviceBySignKey(signKey);
    return device && device.userId === userId && device.revokedAt === null ? device : null;
  }

  /** An encrypted scope the caller may at least read, or null (the reply is sent). */
  async function encryptedScope(
    request: FastifyRequest<{ Params: Pick<Params, 'id' | 'scopeId'> }>,
    reply: FastifyReply,
    needed: 'view' | 'full' = 'view',
  ) {
    const access = await ctx.access.workspace(request.params.id);
    const userId = request.auth!.user.id;
    const scope = access.scope(request.params.scopeId);
    const role = access.isMember(userId)
      ? access.roles(userId).get(request.params.scopeId)
      : undefined;
    if (!scope || !atLeast(role, 'view')) {
      void fail(reply, 404, 'not_found', 'No such teamspace.');
      return null;
    }
    if (!scope.encrypted) {
      void fail(reply, 400, 'not_encrypted', 'This teamspace isn’t end-to-end encrypted.');
      return null;
    }
    if (!atLeast(role, needed)) {
      void fail(reply, 403, 'forbidden', 'Only people with full access can do this.');
      return null;
    }
    return { access, scope, userId };
  }

  /**
   * Check envelopes for a scope's `epoch`: each signed by `sender`, for a live device whose
   * fingerprint it names, of someone who may read the scope. A problem, or null.
   */
  async function checkHandouts(
    access: WorkspaceAccess,
    scopeId: string,
    epoch: number,
    sender: Uint8Array | null,
    list: readonly Handout[],
  ): Promise<
    | { problem: string }
    | { sender: Uint8Array; items: { deviceId: string; envelope: Uint8Array; userId: string }[] }
  > {
    const readers = new Set(keys.readersOf(access, scopeId));
    const items: { deviceId: string; envelope: Uint8Array; userId: string }[] = [];
    let from = sender;
    const seen = new Set<string>();
    for (const h of list) {
      if (seen.has(h.deviceId)) return { problem: 'One envelope per device.' };
      seen.add(h.deviceId);
      const envelope = bytes(h.envelope);
      const header = verifyEnvelope(envelope);
      if (!header) return { problem: 'An envelope’s signature doesn’t hold.' };
      if (header.scope !== scopeId || header.epoch !== epoch) {
        return { problem: 'An envelope is for another teamspace or key.' };
      }
      if (from && !same(from, header.sender))
        return { problem: 'Envelopes from more than one device.' };
      from = header.sender;
      const device = await store.e2e.device(h.deviceId);
      if (!device || device.revokedAt !== null) return { problem: 'No such device.' };
      if (!same(deviceFingerprint(device.publicKeys), header.recipient)) {
        return { problem: 'An envelope is sealed to another device.' };
      }
      if (!readers.has(device.userId)) {
        return { problem: 'A device’s owner can’t read this teamspace.' };
      }
      items.push({ deviceId: device.id, envelope, userId: device.userId });
    }
    if (!from) return { problem: 'No envelopes.' };
    return { sender: from, items };
  }

  // --- Devices ---------------------------------------------------------------------

  app.post<{ Body: { publicKeys: string; name: string } }>(
    '/api/devices',
    {
      preHandler: signedIn,
      schema: {
        body: {
          type: 'object',
          required: ['publicKeys', 'name'],
          properties: { publicKeys: b64(64), name: { type: 'string', maxLength: 100 } },
        },
      },
    },
    async (request, reply) => {
      const userId = request.auth!.user.id;
      const publicKeys = bytes(request.body.publicKeys);
      if (publicKeys.byteLength !== 64)
        return fail(reply, 400, 'invalid', 'Public keys are 64 bytes.');
      const name = request.body.name.trim() || 'Device';
      try {
        const { device, created } = await store.e2e.addDevice(userId, publicKeys, name);
        if (created) {
          await tellUser(userId, { e2e: 'device', deviceId: device.id, name, revoked: false });
          // Teammates' devices hand it the keys of the encrypted teamspaces it may read.
          for (const w of await store.workspacesOf(userId)) await keys.askHandout(w.id, userId);
        }
        return reply.code(created ? 201 : 200).send({ device: view(device) });
      } catch (error) {
        if (error instanceof DeviceLimitError) {
          return fail(
            reply,
            409,
            'device_limit',
            'Too many devices: revoke one you no longer use.',
          );
        }
        if (error instanceof Error && error.message === 'These keys belong to another device') {
          return fail(reply, 409, 'device_conflict', error.message);
        }
        throw error;
      }
    },
  );

  app.get('/api/devices', { preHandler: signedIn }, async (request) => ({
    devices: (await store.e2e.devicesOf(request.auth!.user.id)).map(view),
  }));

  app.delete<{ Params: Pick<Params, 'deviceId'> }>(
    '/api/devices/:deviceId',
    {
      preHandler: signedIn,
      schema: { params: { type: 'object', properties: { deviceId: uuid } } },
    },
    async (request, reply) => {
      const userId = request.auth!.user.id;
      const device = await store.e2e.device(request.params.deviceId);
      const scopes = await store.e2e.revokeDevice(userId, request.params.deviceId);
      if (!scopes || !device) return fail(reply, 404, 'not_found', 'No such device.');
      const byWorkspace = new Map<string, string[]>();
      for (const s of scopes) {
        byWorkspace.set(s.workspaceId, [...(byWorkspace.get(s.workspaceId) ?? []), s.scopeId]);
      }
      for (const [workspaceId, scopeIds] of byWorkspace)
        await keys.needRotation(workspaceId, scopeIds);
      await tellUser(userId, {
        e2e: 'device',
        deviceId: device.id,
        name: device.name,
        revoked: true,
      });
      return reply.code(204).send();
    },
  );

  // --- Scope keys ------------------------------------------------------------------

  const scopeParams = { type: 'object', properties: { id: uuid, scopeId: uuid } } as const;

  app.get<{ Params: Pick<Params, 'id' | 'scopeId'>; Querystring: { device: string } }>(
    '/api/workspaces/:id/scopes/:scopeId/keys',
    {
      preHandler: signedIn,
      schema: {
        params: scopeParams,
        querystring: { type: 'object', required: ['device'], properties: { device: uuid } },
      },
    },
    async (request, reply) => {
      const found = await encryptedScope(request, reply);
      if (!found) return reply;
      const device = await store.e2e.device(request.query.device);
      if (!device || device.userId !== found.userId || device.revokedAt !== null) {
        return fail(reply, 404, 'not_found', 'No such device.');
      }
      const list = await store.e2e.envelopesFor(found.scope.id, device.id);
      return {
        epoch: found.scope.epoch,
        needsRotation: found.scope.needsRotation,
        envelopes: list.map((e) => ({ epoch: e.epoch, envelope: base64(e.envelope) })),
      };
    },
  );

  app.post<{
    Params: Pick<Params, 'id' | 'scopeId'>;
    Body: { epoch: number; envelopes: Handout[] };
  }>(
    '/api/workspaces/:id/scopes/:scopeId/keys',
    {
      preHandler: signedIn,
      schema: {
        params: scopeParams,
        body: {
          type: 'object',
          required: ['epoch', 'envelopes'],
          properties: { epoch: { type: 'integer', minimum: 1 }, envelopes },
        },
      },
    },
    async (request, reply) => {
      const found = await encryptedScope(request, reply);
      if (!found) return reply;
      const { access, scope, userId } = found;
      // The current key, or an earlier one (a new member reads what was written before).
      const epoch = request.body.epoch;
      if (epoch > scope.epoch) {
        return fail(reply, 409, 'stale_epoch', 'No such key yet.');
      }
      const checked = await checkHandouts(access, scope.id, epoch, null, request.body.envelopes);
      if ('problem' in checked) return fail(reply, 400, 'invalid', checked.problem);
      const sender = await ownDevice(userId, checked.sender);
      if (!sender)
        return fail(reply, 403, 'forbidden', 'Envelopes must come from a device of yours.');
      // Handed over by a device that has that key; the very first one by someone with full
      // access (only the first epoch starts with nobody holding it).
      const holders = await store.e2e.holders(scope.id, epoch);
      const first =
        epoch === 1 && holders.size === 0 && atLeast(access.roles(userId).get(scope.id), 'full');
      if (!holders.has(sender.id) && !first) {
        return fail(reply, 403, 'forbidden', 'Only a device that has the key can hand it over.');
      }
      const added = await store.e2e.putEnvelopes(scope.id, epoch, checked.items);
      keys.signal(
        access.workspaceId,
        checked.items
          .filter((i) => i.userId !== userId || i.deviceId !== sender.id)
          .map((i) => i.userId),
        { e2e: 'epoch', scopeId: scope.id, epoch },
      );
      return { added };
    },
  );

  app.get<{ Params: Pick<Params, 'id' | 'scopeId'> }>(
    '/api/workspaces/:id/scopes/:scopeId/pending-devices',
    { preHandler: signedIn, schema: { params: scopeParams } },
    async (request, reply) => {
      const found = await encryptedScope(request, reply);
      if (!found) return reply;
      const { access, scope } = found;
      const holders = await store.e2e.holders(scope.id, scope.epoch);
      const devices = await store.e2e.liveDevicesOf(keys.readersOf(access, scope.id));
      return {
        epoch: scope.epoch,
        devices: devices
          .filter((d) => !holders.has(d.id))
          .map((d) => ({ ...view(d), userId: d.userId })),
      };
    },
  );

  app.post<{
    Params: Pick<Params, 'id' | 'scopeId'>;
    Body: { from: number; envelopes: Handout[] };
  }>(
    '/api/workspaces/:id/scopes/:scopeId/rotate',
    {
      preHandler: signedIn,
      schema: {
        params: scopeParams,
        body: {
          type: 'object',
          required: ['from', 'envelopes'],
          properties: { from: { type: 'integer', minimum: 1 }, envelopes },
        },
      },
    },
    async (request, reply) => {
      const found = await encryptedScope(request, reply, 'full');
      if (!found) return reply;
      const { access, scope, userId } = found;
      if (request.body.from !== scope.epoch) {
        return fail(reply, 409, 'stale_epoch', 'Someone made a new key first.');
      }
      const next = scope.epoch + 1;
      const checked = await checkHandouts(access, scope.id, next, null, request.body.envelopes);
      if ('problem' in checked) return fail(reply, 400, 'invalid', checked.problem);
      const sender = await ownDevice(userId, checked.sender);
      if (!sender)
        return fail(reply, 403, 'forbidden', 'Envelopes must come from a device of yours.');
      if (!checked.items.some((i) => i.deviceId === sender.id)) {
        return fail(reply, 400, 'invalid', 'Seal the new key to your own device too.');
      }
      if (!(await store.e2e.rotate(scope.id, scope.epoch, checked.items))) {
        return fail(reply, 409, 'stale_epoch', 'Someone made a new key first.');
      }
      await ctx.access.changed(access.workspaceId);
      keys.signal(access.workspaceId, keys.readersOf(access, scope.id), {
        e2e: 'epoch',
        scopeId: scope.id,
        epoch: next,
      });
      return { epoch: next };
    },
  );

  // --- Sealed docs -----------------------------------------------------------------

  app.post<{ Params: Pick<Params, 'id' | 'docId'>; Body: { upTo: number; snapshot: string } }>(
    '/api/workspaces/:id/docs/:docId/compact',
    {
      preHandler: signedIn,
      bodyLimit: 12 * 1024 * 1024,
      schema: {
        params: {
          type: 'object',
          properties: { id: uuid, docId: { type: 'string', minLength: 1, maxLength: 128 } },
        },
        body: {
          type: 'object',
          required: ['upTo', 'snapshot'],
          properties: { upTo: { type: 'integer', minimum: 1 }, snapshot: b64(8 * 1024 * 1024) },
        },
      },
    },
    async (request, reply) => {
      const { id, docId } = request.params;
      const userId = request.auth!.user.id;
      const access = await ctx.access.workspace(id);
      if (!access.isMember(userId)) return fail(reply, 404, 'not_found', 'No such workspace.');
      if (!access.isSealed(docId) || access.placementOf(docId) === undefined) {
        return fail(reply, 400, 'not_encrypted', 'Not a page of an encrypted teamspace.');
      }
      if (!(await access.canWrite(access.roles(userId), docId, null, userId))) {
        return fail(reply, 403, 'forbidden', 'You can’t edit this page.');
      }
      const snapshot = bytes(request.body.snapshot);
      const header = verifySealedUpdate(id, docId, snapshot);
      const scope = access.scope(access.placementOf(docId)!);
      if (!header || !scope || header.scope !== scope.id || header.epoch !== scope.epoch) {
        return fail(
          reply,
          400,
          'invalid',
          'The snapshot isn’t sealed for this page’s current key.',
        );
      }
      const device = await ownDevice(userId, header.author);
      if (!device)
        return fail(reply, 403, 'forbidden', 'The snapshot must come from a device of yours.');
      const seq = await store.compactSealed(id, docId, request.body.upTo, {
        docId,
        data: snapshot,
        deviceId: device.id,
        userId,
        sealedEpoch: header.epoch,
      });
      if (seq !== null) ctx.realtime.logChanged?.(id);
      return { seq };
    },
  );

  // --- Recovery backup -------------------------------------------------------------

  app.get('/api/key-backup', { preHandler: signedIn }, async (request, reply) => {
    const blob = await store.e2e.backup(request.auth!.user.id);
    if (!blob) return fail(reply, 404, 'not_found', 'No recovery backup yet.');
    return { blob: base64(blob) };
  });

  app.put<{ Body: { blob: string } }>(
    '/api/key-backup',
    {
      preHandler: signedIn,
      bodyLimit: 2 * 1024 * 1024,
      schema: {
        body: {
          type: 'object',
          required: ['blob'],
          properties: { blob: b64(MAX_KEY_BACKUP_BYTES) },
        },
      },
    },
    async (request, reply) => {
      const blob = bytes(request.body.blob);
      if (blob.byteLength === 0) return fail(reply, 400, 'invalid', 'Empty backup.');
      await store.e2e.setBackup(request.auth!.user.id, blob);
      return reply.code(204).send();
    },
  );

  app.delete('/api/key-backup', { preHandler: signedIn }, async (request, reply) => {
    await store.e2e.setBackup(request.auth!.user.id, null);
    return reply.code(204).send();
  });

  return keys;
}
