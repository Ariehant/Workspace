/**
 * A server reached over SSH (teammates over SSH): a fixed address on this computer,
 * `http://127.0.0.1:<port>`, whose connections go through an SSH connection to the server's
 * gateway, to the server. The app, the hub and sync use that address as the server's.
 *
 * - The gateway's host key must have the fingerprint the invite code gave (no "trust on first
 *   use"); a different one stops it, with a warning.
 * - It signs in with the invite's token (user `invite`, only to join), then with this
 *   computer's own key.
 * - It stays connected while the app runs, reconnecting with backoff (1 s, doubling, at most
 *   30 s); connections made while it's down wait up to 15 s for it.
 */
import { createHash } from 'node:crypto';
import { createServer, type AddressInfo, type Server, type Socket } from 'node:net';
import ssh2, { type Client as SshClient } from 'ssh2';

const { Client } = ssh2;

/** The destination the gateway forwards to its server. */
const DESTINATION = 'workspace';
const WAIT_MS = 15_000;
const MAX_BACKOFF_MS = 30_000;

export interface TunnelTarget {
  host: string;
  port: number;
  /** `SHA256:…` */
  fingerprint: string;
}

export type TunnelAuth = { kind: 'invite'; token: string } | { kind: 'key'; privateKey: string };

export type TunnelState =
  { state: 'connecting' } | { state: 'connected' } | { state: 'offline'; error: string };

const fingerprintOf = (key: Buffer) =>
  `SHA256:${createHash('sha256').update(key).digest('base64').replace(/=+$/, '')}`;

/** Why a connection failed, for people. */
export function tunnelProblem(error: unknown, target: TunnelTarget, seen: string | null): string {
  if (seen && seen !== target.fingerprint) {
    return `The server’s SSH key isn’t the one in the invite (it is ${seen}). Someone may be in between: ask whoever invited you.`;
  }
  const text = error instanceof Error ? error.message : String(error);
  const code = (error as { code?: string } | null)?.code;
  if (/authentication/i.test(text)) {
    return 'The server didn’t let this computer in: the invite was used, revoked or has expired, or this computer’s key was removed.';
  }
  if (code === 'ECONNREFUSED') return `Nothing answers at ${target.host}:${target.port}.`;
  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') return `Can’t find ${target.host}.`;
  if (code === 'ETIMEDOUT' || /timed out/i.test(text)) {
    return `${target.host}:${target.port} doesn’t answer (is the port open on its router?).`;
  }
  return `Can’t connect to ${target.host}:${target.port} (${text}).`;
}

export class SshTunnel {
  private client: SshClient | null = null;
  private ready = false;
  private listener: Server | null = null;
  private stopped = false;
  private attempt = 0;
  private retry: ReturnType<typeof setTimeout> | null = null;
  private waiting: (() => void)[] = [];
  private sockets = new Set<Socket>();
  current: TunnelState = { state: 'connecting' };

  constructor(
    readonly target: TunnelTarget,
    private auth: TunnelAuth,
    private readonly onState: (state: TunnelState) => void = () => {},
  ) {}

  /** Listen at `127.0.0.1:port` (0: any free port) and connect; resolves with the port. */
  async listen(port: number): Promise<number> {
    const listener = createServer((socket) => void this.carry(socket));
    await new Promise<void>((resolve, reject) => {
      listener.once('error', reject);
      listener.listen(port, '127.0.0.1', () => {
        listener.off('error', reject);
        resolve();
      });
    });
    this.listener = listener;
    this.connect();
    return (listener.address() as AddressInfo).port;
  }

  /** Connected, or why not (waits for the first attempt to finish). */
  waitConnected(timeoutMs = WAIT_MS): Promise<TunnelState> {
    if (this.current.state !== 'connecting') return Promise.resolve(this.current);
    return new Promise((resolve) => {
      const timer = setTimeout(() => resolve(this.current), timeoutMs);
      this.waiting.push(() => {
        clearTimeout(timer);
        resolve(this.current);
      });
    });
  }

  /** Sign in another way from now on (with this computer's key, after joining). */
  reconnectWith(auth: TunnelAuth) {
    this.auth = auth;
    this.attempt = 0;
    const old = this.client;
    // Replaced: its close doesn't schedule a retry.
    this.client = null;
    this.ready = false;
    old?.end();
    if (this.retry) clearTimeout(this.retry);
    this.connect();
  }

  stop() {
    this.stopped = true;
    if (this.retry) clearTimeout(this.retry);
    this.client?.end();
    for (const socket of this.sockets) socket.destroy();
    this.listener?.close();
    this.flush();
  }

  private setState(next: TunnelState) {
    this.current = next;
    this.onState(next);
    if (next.state !== 'connecting') this.flush();
  }

  private flush() {
    const waiting = this.waiting;
    this.waiting = [];
    for (const done of waiting) done();
  }

  private connect() {
    if (this.stopped) return;
    const client = new Client();
    this.client = client;
    this.ready = false;
    let seen: string | null = null;
    let failure: string | null = null;
    if (this.current.state !== 'connecting') this.setState({ state: 'connecting' });
    client.on('ready', () => {
      this.ready = true;
      this.attempt = 0;
      this.setState({ state: 'connected' });
    });
    client.on('error', (error) => {
      failure = tunnelProblem(error, this.target, seen);
    });
    client.on('end', () => {
      if (this.client === client) this.ready = false;
    });
    client.on('close', () => {
      if (this.client !== client) return;
      this.ready = false;
      this.client = null;
      if (this.stopped) return;
      this.setState({ state: 'offline', error: failure ?? 'The SSH connection closed.' });
      const delay = Math.min(MAX_BACKOFF_MS, 1_000 * 2 ** this.attempt++);
      this.retry = setTimeout(() => this.connect(), delay);
    });
    const auth =
      this.auth.kind === 'invite'
        ? { username: 'invite', password: this.auth.token }
        : { username: 'workspace', privateKey: this.auth.privateKey };
    client.connect({
      host: this.target.host,
      port: this.target.port,
      ...auth,
      tryKeyboard: false,
      readyTimeout: 15_000,
      keepaliveInterval: 30_000,
      hostVerifier: (key: Buffer) => {
        seen = fingerprintOf(key);
        return seen === this.target.fingerprint;
      },
    });
  }

  /** A connection to the local address: through the SSH connection, once it's up. */
  private async carry(socket: Socket) {
    this.sockets.add(socket);
    socket.once('close', () => this.sockets.delete(socket));
    socket.on('error', () => {});
    socket.pause();
    // Twice at most: a connection that just dropped is noticed on the first try.
    for (let attempt = 0; attempt < 2 && !socket.destroyed; attempt++) {
      if (!(await this.up())) break;
      const channel = await this.open(socket.remotePort ?? 0);
      if (!channel) {
        this.ready = false;
        continue;
      }
      if (socket.destroyed) return void channel.close();
      channel.on('error', () => socket.destroy());
      channel.on('close', () => socket.destroy());
      socket.on('close', () => channel.close());
      socket.pipe(channel).pipe(socket);
      socket.resume();
      return;
    }
    socket.destroy();
  }

  /** Wait (15 s at most) for the SSH connection; whether it's up. */
  private async up(): Promise<boolean> {
    if (this.ready) return true;
    if (this.stopped) return false;
    if (this.current.state === 'offline' && this.retry) {
      // Someone needs it now: try at once rather than after the backoff.
      clearTimeout(this.retry);
      this.retry = null;
      this.attempt = 0;
      this.connect();
    }
    const start = Date.now();
    while (!this.ready && !this.stopped && Date.now() - start < WAIT_MS) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 250);
        this.waiting.push(() => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
    return this.ready;
  }

  private open(sourcePort: number): Promise<ssh2.ClientChannel | null> {
    const client = this.client;
    if (!client) return Promise.resolve(null);
    return new Promise((resolve) => {
      try {
        client.forwardOut('127.0.0.1', sourcePort, DESTINATION, 80, (error, channel) =>
          resolve(error ? null : channel),
        );
      } catch {
        resolve(null);
      }
    });
  }
}
