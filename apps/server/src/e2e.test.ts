/**
 * End-to-end encrypted teamspaces on the server: real server, Postgres and sockets. The
 * server only ever sees sealed bytes for them; it checks who signed what and who may have
 * which key, and never reads a page. (Sealed updates here are signed for real, with random
 * bytes for ciphertext: see `@workspace/native/testing`.)
 *
 * Lab: Ada (owner), Mo (member). "Vault" is an encrypted teamspace Ada makes.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import {
  testEnvelope,
  testSealedUpdate,
  testSigner,
  type TestSigner,
} from '@workspace/native/testing';
import { PgStore } from '@workspace/storage-remote';
import { createTestDatabase } from '@workspace/storage-remote/testing';
import {
  PROTOCOL_VERSION,
  SCOPE_ENCRYPTED,
  decodeServer,
  encodeClient,
  unbundleSealed,
  type ClientMessage,
  type ServerMessage,
} from '@workspace/sync';
import { afterAll, afterEach, beforeAll, describe, expect, inject, it } from 'vitest';
import WebSocket from 'ws';
import * as Y from 'yjs';
import { buildServer } from './app';
import { loadConfig } from './config';
import { FsStorage } from './files';

let dir: string;
const cleanups: (() => Promise<unknown> | void)[] = [];
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'workspace-e2e-'));
});
// Each test's server and database go when it ends (Postgres has only so many connections).
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

const until = async (done: () => boolean | Promise<boolean>, what: string, ms = 10_000) => {
  const start = Date.now();
  while (!(await done())) {
    if (Date.now() - start > ms) throw new Error(`Timed out: ${what}`);
    await new Promise((r) => setTimeout(r, 10));
  }
};

const b64 = (data: Uint8Array) => Buffer.from(data).toString('base64');
const plainEdit = (text: string) => {
  const doc = new Y.Doc();
  doc.getText('t').insert(0, text);
  return Y.encodeStateAsUpdate(doc);
};

async function world(env: Record<string, string> = { E2E_TEAMSPACES: 'on' }) {
  const store = new PgStore(await createTestDatabase(inject('pgUrl')), { max: 8 });
  await store.migrate();
  const config = loadConfig({
    DATABASE_URL: 'postgres://unused',
    LOG_LEVEL: 'silent',
    FILES_DIR: dir,
    SIGNUP: 'open',
    PUBLIC_URL: 'http://app.test',
    ...env,
  });
  const app = buildServer({ config, store, files: new FsStorage(dir), mailer: null });
  await app.listen({ host: '127.0.0.1', port: 0 });
  const port = (app.server.address() as AddressInfo).port;
  cleanups.push(
    () => app.close(),
    () => store.close(),
  );
  const call = async (method: string, url: string, token: string, payload?: object) => {
    const res = await app.inject({
      method: method as 'GET',
      url,
      payload,
      headers: { authorization: `Bearer ${token}` },
    });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    return { status: res.statusCode, body: (res.body ? res.json() : {}) as Record<string, any> };
  };
  const signup = async (name: string) => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/auth/signup',
      headers: { 'x-workspace-client': 'test' },
      payload: { email: `${name}@lab.io`, name, password: 'long password', client: 'desktop' },
    });
    return { token: res.json().token as string, id: res.json().user.id as string };
  };
  const ada = await signup('ada');
  const mo = await signup('mo');
  const ws = (await call('POST', '/api/workspaces', ada.token, { name: 'Lab' })).body.workspace
    .id as string;
  const invite = await call('POST', `/api/workspaces/${ws}/invites`, ada.token, {
    emails: ['mo@lab.io'],
    role: 'member',
  });
  const inviteToken = (invite.body.invites[0].link as string).split('/invite/')[1];
  expect((await call('POST', `/api/invites/${inviteToken}/accept`, mo.token)).status).toBe(200);

  /** A raw sync socket (replica), with everything it was sent. */
  const connect = async (token: string, deviceId: string, protocol = PROTOCOL_VERSION) => {
    const socket = new WebSocket(`ws://127.0.0.1:${port}/api/sync/${ws}`, {
      headers: { authorization: `Bearer ${token}` },
    });
    const received: ServerMessage[] = [];
    let closed: number | null = null;
    socket.on('message', (data) => received.push(decodeServer(new Uint8Array(data as Buffer))));
    socket.on('close', (code) => (closed = code));
    await new Promise((resolve, reject) => socket.once('open', resolve).once('error', reject));
    cleanups.push(() => socket.close());
    const send = (m: ClientMessage) => socket.send(encodeClient(m));
    send({ type: 'hello', protocol, mode: 'replica', cursor: 0, deviceId, known: [] });
    await until(() => received.some((m) => m.type === 'caught-up') || closed !== null, 'caught up');
    let localId = 0;
    const of = <T extends ServerMessage['type']>(type: T) =>
      received.filter((m): m is Extract<ServerMessage, { type: T }> => m.type === type);
    /** Push and wait for the ack: which were denied. */
    const push = async (items: { docId: string; update: Uint8Array; scope?: string }[]) => {
      const acks = of('ack').length;
      send({ type: 'push', items: items.map((i) => ({ ...i, localId: ++localId })) });
      await until(() => of('ack').length > acks || closed !== null, 'ack');
      return of('ack')[acks]?.items.map((i) => i.denied);
    };
    return { received, of, push, send, closed: () => closed };
  };

  /** Make a device for someone (registered with the server). */
  const device = async (token: string, name: string) => {
    const signer = testSigner();
    const res = await call('POST', '/api/devices', token, {
      publicKeys: b64(signer.publicKeys),
      name,
    });
    expect(res.status).toBe(201);
    return {
      signer,
      id: res.body.device.id as string,
      safetyCode: res.body.device.safetyCode as string,
    };
  };

  return { app, store, call, ada, mo, ws, connect, device };
}

type World = Awaited<ReturnType<typeof world>>;

/** Ada's encrypted teamspace "Vault" (everyone may edit), and her device holding its key. */
async function vault(w: World) {
  const created = await w.call('POST', `/api/workspaces/${w.ws}/teamspaces`, w.ada.token, {
    name: 'Vault',
    encrypted: true,
  });
  expect(created.status).toBe(201);
  expect(created.body.scope).toMatchObject({ encrypted: true, epoch: 1 });
  const scopeId = created.body.scope.id as string;
  const adaDevice = await w.device(w.ada.token, 'Ada’s laptop');
  const first = await w.call(
    'POST',
    `/api/workspaces/${w.ws}/scopes/${scopeId}/keys`,
    w.ada.token,
    {
      epoch: 1,
      envelopes: [
        {
          deviceId: adaDevice.id,
          envelope: b64(testEnvelope(adaDevice.signer, adaDevice.signer.publicKeys, scopeId, 1)),
        },
      ],
    },
  );
  expect(first.body).toEqual({ added: 1 });
  return { scopeId, adaDevice };
}

const seal = (w: World, signer: TestSigner, doc: string, scope: string, epoch: number) =>
  testSealedUpdate(signer, w.ws, doc, scope, epoch);

describe('encrypted teamspaces', () => {
  it('are made only with E2E_TEAMSPACES on, and the server says whether it is', async () => {
    const off = await world({});
    const res = await off.call('POST', `/api/workspaces/${off.ws}/teamspaces`, off.ada.token, {
      name: 'Vault',
      encrypted: true,
    });
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('e2e_disabled');
    expect((await off.app.inject({ url: '/api/auth/config' })).json().e2eTeamspaces).toBe(false);
    const on = await world();
    expect((await on.app.inject({ url: '/api/auth/config' })).json().e2eTeamspaces).toBe(true);
  });

  it('sync stores sealed pushes as they are and refuses forged, misplaced and plain ones', async () => {
    const w = await world();
    const { scopeId, adaDevice } = await vault(w);
    const ada = await w.connect(w.ada.token, 'ada-laptop');
    // The scope is flagged encrypted for version 9 clients.
    const access = ada.of('access').at(-1)!;
    expect(access.scopes.find((s) => s.id === scopeId)?.flags).toBe(SCOPE_ENCRYPTED);

    const good = seal(w, adaDevice.signer, 'vault-page', scopeId, 1);
    expect(await ada.push([{ docId: 'vault-page', update: good, scope: scopeId }])).toEqual([
      false,
    ]);
    // Stored apart from plain updates: nothing that reads docs sees it.
    expect(await w.store.sealedRows(w.ws, 'vault-page')).toEqual([good]);
    expect(await w.store.docState(w.ws, 'vault-page')).toBeNull();

    const forged = Uint8Array.from(seal(w, adaDevice.signer, 'vault-page', scopeId, 1));
    forged[60]! ^= 1;
    const otherDoc = seal(w, adaDevice.signer, 'elsewhere', scopeId, 1);
    const stranger = seal(w, testSigner(), 'vault-page', scopeId, 1);
    const oldEpoch = seal(w, adaDevice.signer, 'vault-page', scopeId, 7);
    expect(
      await ada.push([
        { docId: 'vault-page', update: forged },
        { docId: 'vault-page', update: otherDoc },
        { docId: 'vault-page', update: stranger },
        { docId: 'vault-page', update: oldEpoch },
        { docId: 'vault-page', update: plainEdit('in the clear') },
      ]),
    ).toEqual([true, true, true, true, true]);
    expect(await w.store.sealedRows(w.ws, 'vault-page')).toEqual([good]);
    // A device of someone else (Mo's, signing as himself) isn't Ada's: refused on her connection.
    const moDevice = await w.device(w.mo.token, 'Mo’s phone');
    const asMo = seal(w, moDevice.signer, 'vault-page', scopeId, 1);
    expect(await ada.push([{ docId: 'vault-page', update: asMo }])).toEqual([true]);

    // Sealed bytes for a plain teamspace's doc aren't a Yjs update: a protocol error.
    const plainScope = access.scopes.find((s) => s.kind === 'teamspace' && !s.flags)!.id;
    const probe = await w.connect(w.ada.token, 'ada-probe');
    await probe.push([
      {
        docId: 'plain-page',
        update: seal(w, adaDevice.signer, 'plain-page', plainScope, 1),
        scope: plainScope,
      },
    ]);
    await until(() => probe.closed() !== null, 'closed');
    expect(await w.store.docState(w.ws, 'plain-page')).toBeNull();
    expect(await w.store.sealedRows(w.ws, 'plain-page')).toEqual([]);

    // Mo (he may edit the Vault) gets it as a bundle.
    const mo = await w.connect(w.mo.token, 'mo-phone');
    const got = mo
      .of('updates')
      .flatMap((m) => m.items)
      .find((i) => i.docId === 'vault-page')!;
    expect(unbundleSealed(got.update)).toEqual([good]);
    // And so does his push, from his own device.
    const moEdit = seal(w, moDevice.signer, 'vault-page', scopeId, 1);
    expect(await mo.push([{ docId: 'vault-page', update: moEdit }])).toEqual([false]);
    await until(
      () => ada.of('updates').some((m) => m.items.some((i) => i.docId === 'vault-page')),
      'Ada gets Mo’s edit',
    );
  });

  it('version 8 clients never see encrypted scopes or their docs', async () => {
    const w = await world();
    const { scopeId, adaDevice } = await vault(w);
    const ada = await w.connect(w.ada.token, 'ada-laptop');
    await ada.push([
      {
        docId: 'vault-page',
        update: seal(w, adaDevice.signer, 'vault-page', scopeId, 1),
        scope: scopeId,
      },
    ]);
    const old = await w.connect(w.mo.token, 'mo-old-app', 8);
    expect(old.closed()).toBeNull();
    expect(
      old
        .of('access')
        .at(-1)!
        .scopes.some((s) => s.id === scopeId),
    ).toBe(false);
    expect(
      old
        .of('updates')
        .flatMap((m) => m.items)
        .some((i) => i.docId === 'vault-page'),
    ).toBe(false);
  });

  it('keys: handed over by a holder, to devices of readers; pending until then', async () => {
    const w = await world();
    const { scopeId, adaDevice } = await vault(w);
    const base = `/api/workspaces/${w.ws}/scopes/${scopeId}`;
    const moDevice = await w.device(w.mo.token, 'Mo’s phone');
    // Ada's other devices were told about Mo's? No: only Mo's own connections are.
    const pending = await w.call('GET', `${base}/pending-devices`, w.ada.token);
    expect(pending.body.devices.map((d: { id: string }) => d.id)).toEqual([moDevice.id]);
    expect(pending.body.devices[0].safetyCode).toBe(moDevice.safetyCode);

    // Mo has no key yet, and can't hand one out (he holds none, and isn't full).
    expect(
      (await w.call('GET', `${base}/keys?device=${moDevice.id}`, w.mo.token)).body,
    ).toMatchObject({
      epoch: 1,
      envelopes: [],
    });
    const fromMo = await w.call('POST', `${base}/keys`, w.mo.token, {
      epoch: 1,
      envelopes: [
        {
          deviceId: moDevice.id,
          envelope: b64(testEnvelope(moDevice.signer, moDevice.signer.publicKeys, scopeId, 1)),
        },
      ],
    });
    expect(fromMo.status).toBe(403);
    // Envelopes sealed to the wrong device, or for another epoch, are refused.
    const wrong = await w.call('POST', `${base}/keys`, w.ada.token, {
      epoch: 1,
      envelopes: [
        {
          deviceId: moDevice.id,
          envelope: b64(testEnvelope(adaDevice.signer, testSigner().publicKeys, scopeId, 1)),
        },
      ],
    });
    expect(wrong.status).toBe(400);
    const stale = await w.call('POST', `${base}/keys`, w.ada.token, {
      epoch: 1,
      envelopes: [
        {
          deviceId: moDevice.id,
          envelope: b64(testEnvelope(adaDevice.signer, moDevice.signer.publicKeys, scopeId, 2)),
        },
      ],
    });
    expect(stale.status).toBe(400);
    // Ada's device hands it over.
    const moSocket = await w.connect(w.mo.token, 'mo-phone');
    const envelope = testEnvelope(adaDevice.signer, moDevice.signer.publicKeys, scopeId, 1);
    expect(
      (
        await w.call('POST', `${base}/keys`, w.ada.token, {
          epoch: 1,
          envelopes: [{ deviceId: moDevice.id, envelope: b64(envelope) }],
        })
      ).body,
    ).toEqual({ added: 1 });
    await until(
      () => moSocket.of('notify').some((n) => JSON.parse(n.payload).e2e === 'epoch'),
      'Mo is told to fetch his key',
    );
    const mine = await w.call('GET', `${base}/keys?device=${moDevice.id}`, w.mo.token);
    expect(mine.body.envelopes).toEqual([{ epoch: 1, envelope: b64(envelope) }]);
    expect((await w.call('GET', `${base}/pending-devices`, w.ada.token)).body.devices).toEqual([]);
    // Someone else's device id: not found.
    expect((await w.call('GET', `${base}/keys?device=${moDevice.id}`, w.ada.token)).status).toBe(
      404,
    );
  });

  it('losing access drops your envelopes and needs a new key; old-epoch pushes are refused after', async () => {
    const w = await world();
    const { scopeId, adaDevice } = await vault(w);
    const base = `/api/workspaces/${w.ws}/scopes/${scopeId}`;
    const moDevice = await w.device(w.mo.token, 'Mo’s phone');
    await w.call('POST', `${base}/keys`, w.ada.token, {
      epoch: 1,
      envelopes: [
        {
          deviceId: moDevice.id,
          envelope: b64(testEnvelope(adaDevice.signer, moDevice.signer.publicKeys, scopeId, 1)),
        },
      ],
    });
    const adaSocket = await w.connect(w.ada.token, 'ada-laptop');
    // Mo loses access: the Vault becomes Ada's alone.
    const entries = await w.call('PUT', `${base}/access`, w.ada.token, {
      principal: 'workspace',
      role: null,
    });
    expect(entries.status).toBe(200);
    await until(
      async () =>
        (await w.call('GET', `${base}/keys?device=${adaDevice.id}`, w.ada.token)).body
          .needsRotation === true,
      'the Vault needs a new key',
    );
    await until(
      () => adaSocket.of('notify').some((n) => JSON.parse(n.payload).e2e === 'rotate'),
      'Ada is asked to rotate',
    );
    expect(await w.store.e2e.envelopesFor(scopeId, moDevice.id)).toEqual([]);

    // Ada rotates (sealing the new key to her own device).
    const rotated = await w.call('POST', `${base}/rotate`, w.ada.token, {
      from: 1,
      envelopes: [
        {
          deviceId: adaDevice.id,
          envelope: b64(testEnvelope(adaDevice.signer, adaDevice.signer.publicKeys, scopeId, 2)),
        },
      ],
    });
    expect(rotated.body).toEqual({ epoch: 2 });
    // Doing it again from 1: someone was first.
    expect(
      (await w.call('POST', `${base}/rotate`, w.ada.token, { from: 1, envelopes: [] })).status,
    ).toBe(409);
    const keys = await w.call('GET', `${base}/keys?device=${adaDevice.id}`, w.ada.token);
    expect(keys.body).toMatchObject({ epoch: 2, needsRotation: false });

    // A reconnect has the new epoch: old-epoch pushes are refused, new ones stored.
    const again = await w.connect(w.ada.token, 'ada-laptop-2');
    // (Separate pushes: after a refused update, the same push's later ones for that doc are too.)
    const old = seal(w, adaDevice.signer, 'secret', scopeId, 1);
    expect(await again.push([{ docId: 'secret', update: old, scope: scopeId }])).toEqual([true]);
    const current = seal(w, adaDevice.signer, 'secret', scopeId, 2);
    expect(await again.push([{ docId: 'secret', update: current, scope: scopeId }])).toEqual([
      false,
    ]);
    expect(await w.store.sealedRows(w.ws, 'secret')).toEqual([current]);
  });

  it('revoking a device needs a new key for what it held; devices and the recovery backup are yours', async () => {
    const w = await world();
    const { scopeId, adaDevice } = await vault(w);
    const phone = await w.device(w.ada.token, 'Ada’s phone');
    const list = await w.call('GET', '/api/devices', w.ada.token);
    expect(list.body.devices.map((d: { name: string }) => d.name)).toEqual([
      'Ada’s laptop',
      'Ada’s phone',
    ]);
    // The same keys again: the same device.
    const again = await w.call('POST', '/api/devices', w.ada.token, {
      publicKeys: b64(phone.signer.publicKeys),
      name: 'x',
    });
    expect(again.status).toBe(200);
    expect(again.body.device.id).toBe(phone.id);
    // Someone else can't claim them, or revoke Ada's.
    expect(
      (
        await w.call('POST', '/api/devices', w.mo.token, {
          publicKeys: b64(phone.signer.publicKeys),
          name: 'x',
        })
      ).status,
    ).toBe(409);
    expect((await w.call('DELETE', `/api/devices/${phone.id}`, w.mo.token)).status).toBe(404);

    expect((await w.call('DELETE', `/api/devices/${adaDevice.id}`, w.ada.token)).status).toBe(204);
    const scope = await w.store.scopes.model(w.ws);
    expect(scope.scopes.find((s) => s.id === scopeId)?.needsRotation).toBe(true);
    // A revoked device's pushes are refused.
    const socket = await w.connect(w.ada.token, 'ada-revoked');
    expect(
      await socket.push([
        { docId: 'p', update: seal(w, adaDevice.signer, 'p', scopeId, 1), scope: scopeId },
      ]),
    ).toEqual([true]);

    expect((await w.call('GET', '/api/key-backup', w.ada.token)).status).toBe(404);
    expect(
      (await w.call('PUT', '/api/key-backup', w.ada.token, { blob: b64(Uint8Array.of(1, 2, 3)) }))
        .status,
    ).toBe(204);
    expect((await w.call('GET', '/api/key-backup', w.ada.token)).body.blob).toBe(
      b64(Uint8Array.of(1, 2, 3)),
    );
    expect((await w.call('GET', '/api/key-backup', w.mo.token)).status).toBe(404);
    expect((await w.call('DELETE', '/api/key-backup', w.ada.token)).status).toBe(204);
    expect((await w.call('GET', '/api/key-backup', w.ada.token)).status).toBe(404);
  });

  it('a member compacts a sealed doc with a sealed snapshot', async () => {
    const w = await world();
    const { scopeId, adaDevice } = await vault(w);
    const ada = await w.connect(w.ada.token, 'ada-laptop');
    for (let i = 0; i < 3; i++) {
      await ada.push([
        { docId: 'notes', update: seal(w, adaDevice.signer, 'notes', scopeId, 1), scope: scopeId },
      ]);
    }
    const upTo = Math.max(...ada.of('ack').flatMap((a) => a.items.map((i) => i.seq)));
    const snapshot = seal(w, adaDevice.signer, 'notes', scopeId, 1);
    const url = `/api/workspaces/${w.ws}/docs/notes/compact`;
    const forged = seal(w, adaDevice.signer, 'other', scopeId, 1);
    expect((await w.call('POST', url, w.ada.token, { upTo, snapshot: b64(forged) })).status).toBe(
      400,
    );
    const res = await w.call('POST', url, w.ada.token, { upTo, snapshot: b64(snapshot) });
    expect(res.status).toBe(200);
    expect(await w.store.sealedRows(w.ws, 'notes')).toEqual([snapshot]);
    // A plain doc can't be compacted this way.
    expect(
      (
        await w.call('POST', `/api/workspaces/${w.ws}/docs/plain/compact`, w.ada.token, {
          upTo,
          snapshot: b64(snapshot),
        })
      ).status,
    ).toBe(400);
  });

  it('sealed attachments: uploaded to a teamspace you can edit, read by its readers only', async () => {
    const w = await world();
    const { scopeId } = await vault(w);
    const fileId = `e2e-${'ab'.repeat(32)}`;
    const ciphertext = Buffer.from('not readable by the server');
    const upload = (token: string, scope: string | undefined, id = fileId) =>
      w.app.inject({
        method: 'PUT',
        url: `/api/workspaces/${w.ws}/files/${id}`,
        payload: ciphertext,
        headers: {
          authorization: `Bearer ${token}`,
          'content-type': 'application/octet-stream',
          'x-file-name': 'payroll.pdf',
          ...(scope ? { 'x-scope-id': scope } : {}),
        },
      });
    // No (or a plain) teamspace named: refused.
    expect((await upload(w.ada.token, undefined)).statusCode).toBe(403);
    const access = await w.call('GET', `/api/workspaces/${w.ws}/scopes`, w.ada.token);
    const plain = access.body.scopes.find(
      (s: { encrypted: boolean; kind: string }) => s.kind === 'teamspace' && !s.encrypted,
    ).id;
    expect((await upload(w.ada.token, plain)).statusCode).toBe(403);
    // No hash check (it's a keyed hash of what's inside), and no name kept.
    const ok = await upload(w.ada.token, scopeId);
    expect(ok.statusCode).toBe(201);
    expect((await w.store.getFile(w.ws, fileId))?.name).toBe('Encrypted file');
    const get = (token: string) =>
      w.app.inject({
        url: `/api/workspaces/${w.ws}/files/${fileId}`,
        headers: { authorization: `Bearer ${token}` },
      });
    expect((await get(w.mo.token)).body).toBe(ciphertext.toString());
    // Mo loses access: the file is gone for him.
    await w.call('PUT', `/api/workspaces/${w.ws}/scopes/${scopeId}/access`, w.ada.token, {
      principal: 'workspace',
      role: null,
    });
    expect((await get(w.mo.token)).statusCode).toBe(404);
    expect((await get(w.ada.token)).statusCode).toBe(200);
  });
});
