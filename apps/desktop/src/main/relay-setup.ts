/**
 * Teammates over SSH through a VPS of yours (the relay), for a server teammates can't reach
 * directly (carrier-grade NAT, no port open at home). Set up once from here, with the VPS
 * account's password or a key file (neither is kept):
 *
 * 1. The VPS's host key is the one the person checked, and it runs OpenSSH 7.8 or later.
 * 2. A free port on the VPS's loopback is picked (`remotePort`).
 * 3. Two new ed25519 keys go into that account's `authorized_keys`, restricted to that port
 *    (`relayAuthorizedKeys`): the gateway's may only listen there, the join key may only open it.
 * 4. A trial: the gateway's key listens, the join key connects through, and a few bytes come
 *    back, so a VPS that doesn't allow forwarding is caught now rather than by a teammate.
 *
 * The server then gets the keys (`LocalServer.setRelay`) and keeps the reverse forward up; the
 * join key goes into invite codes. `checkRelay` goes the teammates' way, with the join key, and
 * says whether the server's gateway answers at the other end.
 */
import { randomBytes } from 'node:crypto';
import type { Duplex } from 'node:stream';
import { relayAuthorizedKeys, relayTag } from '@workspace/core';
import { utils, type Client } from 'ssh2';
import type { RemoteSetup } from '../shared/ipc';
import { exec, open, shellQuote, signIn } from './remote-server';

type Result<T = true> = { ok: T } | { error: string };

/** What the server needs to keep the relay up (the keys are OpenSSH private keys). */
export interface RelaySettings {
  /** Marks its two lines in `authorized_keys` (`workspace-relay-<id>`). */
  id: string;
  host: string;
  port: number;
  user: string;
  /** The VPS's host key, `SHA256:…` */
  fingerprint: string;
  remotePort: number;
  key: string;
  joinKey: string;
}

const lastLines = (output: string, lines = 5) => output.trim().split('\n').slice(-lines).join('\n');

/** `OpenSSH_9.6p1 Ubuntu-3` → whether it's OpenSSH 7.8 or later (`permitlisten`). */
export function openSshRecent(software: string): boolean {
  const match = /^OpenSSH_(\d+)\.(\d+)/.exec(software);
  if (!match) return false;
  const [major, minor] = [Number(match[1]), Number(match[2])];
  return major > 7 || (major === 7 && minor >= 8);
}

/** Listen on the VPS's loopback `port` (resolves once it does). */
const listen = (client: Client, port: number) =>
  new Promise<void>((resolve, reject) =>
    client.forwardIn('127.0.0.1', port, (error) => (error ? reject(error) : resolve())),
  );

const openPort = (client: Client, port: number) =>
  new Promise<Duplex>((resolve, reject) =>
    client.forwardOut('127.0.0.1', 0, '127.0.0.1', port, (error, stream) =>
      error ? reject(error) : resolve(stream),
    ),
  );

/** The first bytes a stream sends (up to `timeoutMs`). */
const firstBytes = (stream: Duplex, timeoutMs = 10_000) =>
  new Promise<string>((resolve) => {
    let data = '';
    const timer = setTimeout(() => done(), timeoutMs);
    const done = () => {
      clearTimeout(timer);
      stream.destroy();
      resolve(data);
    };
    stream.on('data', (chunk: Buffer) => {
      data += chunk.toString('latin1');
      if (data.includes('\n')) done();
    });
    stream.on('close', done);
    stream.on('error', done);
  });

/** A free port on the VPS's loopback: one it lets the account listen on, then lets go. */
async function freeRemotePort(client: Client): Promise<number | null> {
  for (let attempt = 0; attempt < 8; attempt++) {
    const port = 20_000 + (randomBytes(2).readUInt16BE() % 40_000);
    try {
      await listen(client, port);
      await new Promise<void>((resolve) => client.unforwardIn('127.0.0.1', port, () => resolve()));
      return port;
    } catch {
      // Taken (or forwarding is off: the trial below says which).
    }
  }
  return null;
}

const AUTHORIZED_KEYS = '~/.ssh/authorized_keys';

/**
 * Take the lines tagged `tag` out of `file`, keeping the file itself (and its permissions). The
 * file is only rewritten when grep worked (1: no line left is fine).
 */
const dropLines = (file: string, tag: string) =>
  `(grep -v ${shellQuote(tag)} ${file} > ${file}.workspace; [ $? -le 1 ] && cat ${file}.workspace > ${file}; s=$?; rm -f ${file}.workspace; exit $s)`;

/**
 * Set up the relay on the VPS (`setup.fingerprint` is the host key the person checked, without
 * `SHA256:`). `replace` is an earlier relay's id, whose lines are taken out.
 */
export async function setUpRelay(
  setup: RemoteSetup,
  replace: string | null = null,
): Promise<Result<RelaySettings>> {
  const signedIn = await signIn(setup);
  if ('error' in signedIn) return signedIn;
  const admin = signedIn.ok;
  try {
    const software = (admin as unknown as { _remoteVer?: string })._remoteVer ?? '';
    if (!openSshRecent(software)) {
      return {
        error: `The relay needs OpenSSH 7.8 or later on ${setup.host} (it runs ${software || 'something else'}).`,
      };
    }
    const remotePort =
      (await freeRemotePort(admin)) ?? 20_000 + (randomBytes(2).readUInt16BE() % 40_000);
    const id = randomBytes(6).toString('hex');
    const relayPair = utils.generateKeyPairSync('ed25519', { comment: relayTag(id) });
    const joinPair = utils.generateKeyPairSync('ed25519', { comment: `${relayTag(id)}-join` });
    const lines = relayAuthorizedKeys({
      relayKey: relayPair.public,
      joinKey: joinPair.public,
      remotePort,
      id,
    });
    const file = AUTHORIZED_KEYS;
    // Without the earlier relay's lines.
    const drop = replace ? ` && ${dropLines(file, relayTag(replace))}` : '';
    const added = await exec(
      admin,
      `umask 077 && mkdir -p ~/.ssh && touch ${file}${drop} && printf '%s\\n' ${lines.map(shellQuote).join(' ')} >> ${file}`,
    );
    if (added.code !== 0) {
      return { error: `Couldn’t add the relay’s keys there:\n${lastLines(added.output)}` };
    }
    const settings: RelaySettings = {
      id,
      host: setup.host,
      port: setup.port,
      user: setup.username,
      fingerprint: `SHA256:${setup.fingerprint}`,
      remotePort,
      key: relayPair.private,
      joinKey: joinPair.private,
    };
    const trial = await tryRelay(settings);
    if ('error' in trial) {
      await exec(admin, dropLines(file, relayTag(id))).catch(() => {});
      return trial;
    }
    return { ok: settings };
  } finally {
    admin.end();
  }
}

/** Sign in to the VPS with one of the relay's keys. */
const asRelay = (relay: RelaySettings, privateKey: string) =>
  open(
    {
      host: relay.host,
      port: relay.port,
      username: relay.user,
      fingerprint: relay.fingerprint.replace(/^SHA256:/, ''),
    },
    { privateKey },
  );

/** The gateway's key listens, the join key connects through it, and bytes come back. */
async function tryRelay(relay: RelaySettings): Promise<Result> {
  let listener: Client | null = null;
  let joiner: Client | null = null;
  try {
    listener = await asRelay(relay, relay.key);
    listener.on('tcp connection', (_info, accept) => accept().end('workspace-relay-ok\n'));
    try {
      await listen(listener, relay.remotePort);
    } catch {
      return {
        error: `${relay.host} doesn’t let the relay listen on its port ${relay.remotePort}. Check that its sshd allows forwarding (AllowTcpForwarding yes, the default).`,
      };
    }
    joiner = await asRelay(relay, relay.joinKey);
    let reply = '';
    try {
      reply = await firstBytes(await openPort(joiner, relay.remotePort));
    } catch {
      // Below.
    }
    if (!reply.startsWith('workspace-relay-ok')) {
      return {
        error: `${relay.host} doesn’t let teammates through to the relay’s port. Check that its sshd allows forwarding (AllowTcpForwarding yes, the default).`,
      };
    }
    return { ok: true };
  } catch (error) {
    return { error: `The relay’s keys didn’t work on ${relay.host}: ${(error as Error).message}` };
  } finally {
    listener?.end();
    joiner?.end();
  }
}

/** Go the teammates' way: whether the server's gateway answers through the relay. */
export async function checkRelay(
  relay: RelaySettings,
): Promise<{ state: 'connected' } | { state: 'offline'; error: string }> {
  let joiner: Client | null = null;
  try {
    joiner = await asRelay(relay, relay.joinKey);
    let stream: Duplex;
    try {
      stream = await openPort(joiner, relay.remotePort);
    } catch {
      return {
        state: 'offline',
        error: 'The relay is there, but the server isn’t connected to it (is it running?).',
      };
    }
    const banner = await firstBytes(stream);
    return banner.startsWith('SSH-2.0-')
      ? { state: 'connected' }
      : { state: 'offline', error: 'The server didn’t answer through the relay.' };
  } catch (error) {
    return { state: 'offline', error: `Can’t reach the relay: ${(error as Error).message}` };
  } finally {
    joiner?.end();
  }
}

/** The command that takes a relay's lines out of `authorized_keys` on the VPS. */
export const removeRelayCommand = (id: string) => `sed -i '/${relayTag(id)}/d' ${AUTHORIZED_KEYS}`;
