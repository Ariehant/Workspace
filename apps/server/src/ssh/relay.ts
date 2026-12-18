/**
 * The VPS relay: for a server teammates can't reach directly (behind carrier-grade NAT, with no
 * port open at home), the gateway keeps an SSH connection out to a VPS of its owner's and asks
 * it to listen on its loopback, `127.0.0.1:remotePort` (a reverse forward). Teammates connect to
 * the VPS with the join key, open that port, and run their SSH connection to the gateway through
 * it: the VPS only passes encrypted bytes along, and can't read them or sign anyone in.
 *
 * On the VPS the two keys are restricted in `authorized_keys` (docs/self-hosting.md): the
 * gateway's may only listen on that port, the join key may only open it; neither runs anything.
 *
 * The VPS's host key must have the configured fingerprint. The connection is kept up with
 * keepalives, and made again with backoff (1 s, doubling, at most a minute).
 */
import type { Duplex } from 'node:stream';
import ssh2, { type Client as SshClient } from 'ssh2';
import type { RelayConfig } from '../config';
import { sshFingerprint } from './gateway';

const { Client } = ssh2;

const MAX_BACKOFF_MS = 60_000;

export type RelayState =
  { state: 'connecting' } | { state: 'connected' } | { state: 'offline'; error: string };

export interface RelayOptions {
  relay: RelayConfig;
  /** A teammate's connection, arriving through the VPS. */
  onConnection(stream: Duplex): void;
  log?: (message: string, details?: Record<string, unknown>) => void;
}

/** Why the relay isn't connected, for the owner. */
export function relayProblem(error: unknown, relay: RelayConfig, seen: string | null): string {
  if (seen && seen !== relay.fingerprint) {
    return `The VPS’s SSH key isn’t the one set up (it is ${seen}).`;
  }
  const text = error instanceof Error ? error.message : String(error);
  if (/authentication/i.test(text)) return 'The VPS didn’t take the relay key.';
  if (/forward/i.test(text) || /remote port/i.test(text)) {
    return `The VPS refused to listen on port ${relay.remotePort} (taken, or not allowed for the key).`;
  }
  return `Can’t reach the VPS at ${relay.host}:${relay.port} (${text}).`;
}

export class SshRelay {
  private client: SshClient | null = null;
  private stopped = false;
  private attempt = 0;
  private retry: ReturnType<typeof setTimeout> | null = null;
  current: RelayState = { state: 'connecting' };
  private readonly log: NonNullable<RelayOptions['log']>;

  constructor(private readonly options: RelayOptions) {
    this.log = options.log ?? (() => {});
  }

  start(): void {
    this.stopped = false;
    this.connect();
  }

  close(): void {
    this.stopped = true;
    if (this.retry) clearTimeout(this.retry);
    this.client?.end();
    this.client = null;
  }

  private connect() {
    if (this.stopped) return;
    const { relay } = this.options;
    const client = new Client();
    this.client = client;
    let seen: string | null = null;
    let failure: string | null = null;
    const fail = (why: string) => {
      failure ??= why;
      client.end();
    };
    client.on('ready', () => {
      client.forwardIn('127.0.0.1', relay.remotePort, (error) => {
        if (error) return fail(relayProblem(error, relay, seen));
        this.attempt = 0;
        this.current = { state: 'connected' };
        this.log('ssh relay connected', { host: relay.host, remotePort: relay.remotePort });
      });
    });
    client.on('tcp connection', (info, accept, reject) => {
      if (info.destPort !== relay.remotePort) return reject();
      const stream = accept();
      stream.on('error', () => {});
      this.options.onConnection(stream);
    });
    client.on('error', (error) => {
      failure ??= relayProblem(error, relay, seen);
    });
    client.on('close', () => {
      if (this.client !== client) return;
      this.client = null;
      if (this.stopped) return;
      const error = failure ?? 'The connection to the VPS closed.';
      this.current = { state: 'offline', error };
      this.log('ssh relay offline', { error });
      const delay = Math.min(MAX_BACKOFF_MS, 1_000 * 2 ** this.attempt++);
      this.retry = setTimeout(() => this.connect(), delay);
      this.retry.unref();
    });
    this.current = { state: 'connecting' };
    client.connect({
      host: relay.host,
      port: relay.port,
      username: relay.user,
      privateKey: relay.key,
      tryKeyboard: false,
      readyTimeout: 20_000,
      keepaliveInterval: 15_000,
      keepaliveCountMax: 3,
      hostVerifier: (key: Buffer) => {
        seen = sshFingerprint(key);
        return seen === relay.fingerprint;
      },
    });
  }
}
