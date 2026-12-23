/**
 * The SSH gateway: teammates reach this server from anywhere over SSH, without a domain or a
 * third-party service. It is only a road to this server:
 *
 * - **Who may connect:** a person with a key they registered (`ssh_keys`), whose account is
 *   enabled and in a workspace; or, with the user name `invite` and a pending invite's token
 *   as the password, someone joining (until the invite is used, revoked or expires).
 * - **What they may do:** open a forward to the destination `workspace` (any port), which goes
 *   to this server's own HTTP port. No shell, exec, subsystems, other destinations or reverse
 *   forwards. Every request inside still needs the person's sign-in.
 * - **Revoking:** deleting a key, removing someone or disabling them closes their connections
 *   (`closeKey`, `closeUser`); connections are also checked again every minute.
 *
 * The host key (ed25519) is made once and kept in `hostKeyFile`; invite codes carry its
 * fingerprint, so the teammate's app checks it before sending anything.
 *
 * With a VPS relay (`relay`), teammates' connections also arrive through the VPS
 * (`SshRelay`); they're handled exactly like direct ones, counted under the address `relay`.
 */
import { createHash, timingSafeEqual } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { connect as tcpConnect, type AddressInfo } from 'node:net';
import { dirname } from 'node:path';
import type { Duplex } from 'node:stream';
import type { PgStore } from '@workspace/storage-remote';
import ssh2, { type Connection, type ParsedKey } from 'ssh2';
import type { RelayConfig } from '../config';
import { SshRelay } from './relay';
import { newSshKeyPair } from './keys';

const { Server, utils } = ssh2;

/** The only destination a forward may name: this server. */
export const GATEWAY_DESTINATION = 'workspace';
/** The user name for joining with an invite's token as the password. */
export const INVITE_USER = 'invite';

/** Failed sign-ins from one address before it waits. */
const MAX_FAILURES = 10;
const FAILURE_WINDOW_MS = 10 * 60_000;
/** Time to sign in after connecting. */
const AUTH_TIMEOUT_MS = 30_000;
/** A connection made with an invite lasts this long (enough to join, then use a key). */
const INVITE_SESSION_MS = 15 * 60_000;
const MAX_CONNECTIONS = 500;

export interface GatewayOptions {
  port: number;
  /** Where to listen (all addresses by default). */
  host?: string;
  hostKeyFile: string;
  /** This server's HTTP address, where forwards go (asked for each forward). */
  upstream: () => { host: string; port: number };
  store: PgStore;
  log?: (message: string, details?: Record<string, unknown>) => void;
  /** How often open connections are checked again (tests make it shorter). */
  recheckMs?: number;
  /** A VPS that relays teammates' connections here. */
  relay?: RelayConfig | null;
}

interface Session {
  client: Connection;
  ip: string;
  /** Set once signed in. */
  kind: 'key' | 'invite' | null;
  userId: string | null;
  keyId: string | null;
  invite: string | null;
  since: number;
  forwards: number;
}

/** `SHA256:` and the SHA-256 of a public key's SSH encoding, unpadded base64. */
export function sshFingerprint(publicSsh: Buffer): string {
  return `SHA256:${createHash('sha256').update(publicSsh).digest('base64').replace(/=+$/, '')}`;
}

/**
 * Read a public key given as `ssh-ed25519 AAAA… [comment]`: its one-line form without the
 * comment, and its fingerprint (null: not a public key we take).
 */
export function readPublicKey(text: string): { publicKey: string; fingerprint: string } | null {
  const parsed = utils.parseKey(text.trim());
  if (parsed instanceof Error) return null;
  const key = Array.isArray(parsed) ? parsed[0] : parsed;
  if (!key || key.isPrivateKey()) return null;
  if (!['ssh-ed25519', 'ecdsa-sha2-nistp256', 'ecdsa-sha2-nistp384', 'ssh-rsa'].includes(key.type))
    return null;
  const blob = key.getPublicSSH();
  // RSA keys under 2048 bits aren't taken (the modulus is the blob's last field).
  if (key.type === 'ssh-rsa' && blob.length < 270) return null;
  return {
    publicKey: `${key.type} ${blob.toString('base64')}`,
    fingerprint: sshFingerprint(blob),
  };
}

/** The host key, made the first time (readable by this user only). */
export function hostKey(file: string): { pem: string; key: ParsedKey } {
  if (!existsSync(file)) {
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    const pair = newSshKeyPair('workspace-gateway');
    writeFileSync(file, pair.private, { mode: 0o600, flag: 'wx' });
  }
  const pem = readFileSync(file, 'utf8');
  const parsed = utils.parseKey(pem);
  if (parsed instanceof Error) throw new Error(`SSH host key ${file}: ${parsed.message}`);
  return { pem, key: Array.isArray(parsed) ? parsed[0]! : parsed };
}

export class SshGateway {
  /** The host key's fingerprint, as invite codes and `ssh-keygen -l` show it. */
  readonly fingerprint: string;
  private readonly hostKeyPem: string;
  private readonly server: InstanceType<typeof Server>;
  private readonly sessions = new Set<Session>();
  private readonly failures = new Map<string, { count: number; since: number }>();
  private recheck: ReturnType<typeof setInterval> | null = null;
  private readonly log: NonNullable<GatewayOptions['log']>;
  /** The VPS relay, when there is one. */
  readonly relay: SshRelay | null;

  constructor(private readonly options: GatewayOptions) {
    const { pem, key } = hostKey(options.hostKeyFile);
    this.hostKeyPem = pem;
    this.fingerprint = sshFingerprint(key.getPublicSSH());
    this.log = options.log ?? (() => {});
    this.server = new Server({ hostKeys: [this.hostKeyPem], ident: 'Workspace' }, (client, info) =>
      // Through the relay there's no address: those count together.
      this.accept(client, info.ip ?? 'relay'),
    );
    this.relay = options.relay
      ? new SshRelay({
          relay: options.relay,
          onConnection: (stream) => this.inject(stream),
          log: this.log,
        })
      : null;
    this.server.on('error', (error: Error) =>
      this.log('ssh gateway error', { err: error.message }),
    );
  }

  /** Start listening; the port it listens on. */
  start(): Promise<number> {
    return new Promise((resolve, reject) => {
      this.server.once('error', reject);
      this.server.listen(this.options.port, this.options.host ?? '0.0.0.0', () => {
        this.server.off('error', reject);
        this.recheck = setInterval(() => void this.checkAll(), this.options.recheckMs ?? 60_000);
        this.recheck.unref();
        this.relay?.start();
        resolve((this.server.address() as AddressInfo).port);
      });
    });
  }

  async close(): Promise<void> {
    if (this.recheck) clearInterval(this.recheck);
    this.relay?.close();
    for (const session of this.sessions) session.client.end();
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }

  /** A connection that arrived some other way (through the relay). */
  inject(stream: Duplex): void {
    (this.server as unknown as { injectSocket(socket: Duplex): void }).injectSocket(stream);
  }

  /** How many are signed in now (for tests and the admin view). */
  get connections(): number {
    return [...this.sessions].filter((s) => s.kind).length;
  }

  /** Close a person's connections (removed, disabled, or signed out everywhere). */
  closeUser(userId: string): void {
    for (const s of this.sessions) if (s.userId === userId) this.end(s, 'access ended');
  }

  /** Close the connections made with a key (it was deleted). */
  closeKey(keyId: string): void {
    for (const s of this.sessions) if (s.keyId === keyId) this.end(s, 'key removed');
  }

  private end(session: Session, why: string) {
    this.log('ssh connection closed', { why, user: session.userId });
    session.client.end();
    this.sessions.delete(session);
  }

  private blocked(ip: string): boolean {
    const f = this.failures.get(ip);
    if (!f) return false;
    if (Date.now() - f.since > FAILURE_WINDOW_MS) {
      this.failures.delete(ip);
      return false;
    }
    return f.count >= MAX_FAILURES;
  }

  private failed(ip: string) {
    const f = this.failures.get(ip);
    if (!f || Date.now() - f.since > FAILURE_WINDOW_MS) {
      this.failures.set(ip, { count: 1, since: Date.now() });
    } else {
      f.count++;
    }
  }

  private accept(client: Connection, ip: string) {
    const session: Session = {
      client,
      ip,
      kind: null,
      userId: null,
      keyId: null,
      invite: null,
      since: Date.now(),
      forwards: 0,
    };
    if (this.sessions.size >= MAX_CONNECTIONS) {
      client.end();
      return;
    }
    this.sessions.add(session);
    const timer = setTimeout(() => !session.kind && client.end(), AUTH_TIMEOUT_MS);
    timer.unref();
    client.on('error', () => {});
    client.on('close', () => {
      clearTimeout(timer);
      this.sessions.delete(session);
    });
    client.on('authentication', (ctx) => {
      void this.authenticate(session, ctx).catch((error: unknown) => {
        this.log('ssh sign-in failed', { err: String(error) });
        ctx.reject();
      });
    });
    client.on('ready', () => {
      // Only forwards to this server: no shell, exec or subsystem, no reverse forwards.
      client.on('session', (_accept, reject) => reject());
      client.on('request', (_accept, reject) => reject?.());
      client.on('openssh.streamlocal', (_accept, reject) => reject());
      client.on('tcpip', (accept, reject, info) => {
        if (info.destIP !== GATEWAY_DESTINATION || !session.kind) return reject();
        const { host, port } = this.options.upstream();
        const socket = tcpConnect(port, host);
        socket.once('error', () => reject());
        socket.once('connect', () => {
          socket.removeAllListeners('error');
          const channel = accept();
          session.forwards++;
          channel.on('error', () => socket.destroy());
          socket.on('error', () => channel.destroy());
          channel.pipe(socket).pipe(channel);
        });
      });
    });
  }

  private async authenticate(session: Session, ctx: ssh2.AuthContext) {
    const { ip } = session;
    if (this.blocked(ip)) return ctx.reject();
    if (ctx.method === 'publickey') {
      const fingerprint = sshFingerprint(ctx.key.data);
      const key = await this.options.store.sshKeys.byFingerprint(fingerprint);
      const parsed = key ? utils.parseKey(key.publicKey) : null;
      const stored =
        parsed && !(parsed instanceof Error) ? (Array.isArray(parsed) ? parsed[0] : parsed) : null;
      const same =
        !!stored &&
        stored.type === ctx.key.algo &&
        stored.getPublicSSH().length === ctx.key.data.length &&
        timingSafeEqual(stored.getPublicSSH(), ctx.key.data);
      if (!key || !stored || !same) {
        this.failed(ip);
        return ctx.reject(['publickey', 'password']);
      }
      // Without a signature the client only asks whether this key would do.
      if (!ctx.signature) return ctx.accept();
      if (stored.verify(ctx.blob!, ctx.signature, ctx.hashAlgo) !== true) {
        this.failed(ip);
        return ctx.reject(['publickey', 'password']);
      }
      if (!(await this.options.store.sshKeys.mayConnect(key.userId))) {
        this.failed(ip);
        return ctx.reject(['publickey', 'password']);
      }
      Object.assign(session, { kind: 'key', userId: key.userId, keyId: key.id });
      void this.options.store.sshKeys.touch(key.id).catch(() => {});
      this.log('ssh connected', { user: key.userId, ip });
      return ctx.accept();
    }
    if (ctx.method === 'password' && ctx.username === INVITE_USER) {
      const token = ctx.password;
      const invite = token.length <= 200 ? await this.options.store.teams.inviteInfo(token) : null;
      if (invite?.status !== 'valid') {
        this.failed(ip);
        return ctx.reject(['publickey', 'password']);
      }
      Object.assign(session, { kind: 'invite', invite: token });
      this.log('ssh connected with an invite', { invite: invite.id, ip });
      return ctx.accept();
    }
    if (ctx.method !== 'none') this.failed(ip);
    return ctx.reject(['publickey', 'password']);
  }

  /** Check every connection again: keys still there, people still allowed, invites still open. */
  private async checkAll() {
    const { store } = this.options;
    for (const s of [...this.sessions]) {
      try {
        if (s.kind === 'key') {
          const key = s.keyId ? await store.sshKeys.byId(s.keyId) : null;
          if (!key || !(await store.sshKeys.mayConnect(key.userId))) this.end(s, 'access ended');
        } else if (s.kind === 'invite') {
          const invite = await store.teams.inviteInfo(s.invite!);
          const open = invite?.status === 'valid' || invite?.status === 'accepted';
          if (!open || Date.now() - s.since > INVITE_SESSION_MS) this.end(s, 'invite ended');
        }
      } catch (error) {
        this.log('ssh check failed', { err: String(error) });
      }
    }
  }
}
