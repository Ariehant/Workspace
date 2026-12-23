/**
 * The SSH gateway in Go (`native/go/sshgate`), run as its own process beside the server: the
 * same rules as `SshGateway` (keys and invites, forwards to this server only, access ending
 * at once), without an SSH implementation in the server's heap.
 *
 * The server answers sshgate's questions on a Unix socket in a folder only it can open, over
 * the small API of `native/go/sshgate/authz`: every request and every answer carries an
 * HMAC-SHA256 under a secret made at each start, which reaches sshgate on its stdin (never a
 * command line or the environment). Revocations (`closeKey`, `closeUser`) go to it on the
 * events stream, and it checks every connection again each minute and whenever that stream
 * reconnects.
 *
 * It uses the same host key file as `SshGateway`, so invite codes made before keep working,
 * and it restarts on its own (1 s, doubling to 30 s) if it stops.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import type { PgStore } from '@workspace/storage-remote';
import type { RelayConfig } from '../config';
import { hostKey, sshFingerprint } from './gateway';
import type { RelayState } from './relay';

/** What the server needs from either gateway. */
export interface Gateway {
  readonly fingerprint: string;
  /** The VPS relay's state, when there is one. */
  readonly relay: { readonly current: RelayState } | null;
  start(): Promise<number>;
  close(): Promise<void>;
  closeUser(userId: string): void;
  closeKey(keyId: string): void;
}

export interface GoGatewayOptions {
  /** The sshgate program. */
  bin: string;
  port: number;
  host?: string;
  hostKeyFile: string;
  upstream: () => { host: string; port: number };
  store: PgStore;
  log?: (message: string, details?: Record<string, unknown>) => void;
  relay?: RelayConfig | null;
}

const MAX_SKEW_S = 60;
const PING_MS = 15_000;
const MAX_BODY = 64 << 10;
const MAX_BACKOFF_MS = 30_000;
/** How long sshgate has to start listening. */
const START_TIMEOUT_MS = 30_000;

/** HMAC-SHA256 over the label and parts, each preceded by its length (big-endian u32). */
export function frameMac(secret: Buffer, label: string, ...parts: (string | Buffer)[]): Buffer {
  const h = createHmac('sha256', secret);
  for (const part of [label, ...parts]) {
    const bytes = typeof part === 'string' ? Buffer.from(part) : part;
    const n = Buffer.alloc(4);
    n.writeUInt32BE(bytes.length);
    h.update(n).update(bytes);
  }
  return h.digest();
}

function macOk(want: Buffer, got: string | undefined): boolean {
  if (!got || !/^[0-9a-f]{64}$/.test(got)) return false;
  return timingSafeEqual(want, Buffer.from(got, 'hex'));
}

interface Event {
  kind: 'key' | 'user' | 'invite';
  id: string;
}

export class GoGateway implements Gateway {
  readonly fingerprint: string;
  readonly relay: { current: RelayState } | null;
  private readonly log: NonNullable<GoGatewayOptions['log']>;
  private readonly secret = randomBytes(32);
  private readonly dir: string;
  private readonly socket: string;
  private readonly authz: Server;
  private readonly seen = new Map<string, number>();
  private readonly subscribers = new Set<(event: Event) => void>();
  private child: ChildProcess | null = null;
  private closing = false;
  private port = 0;
  private backoff = 1000;
  private restartTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(private readonly options: GoGatewayOptions) {
    // Made the same way as SshGateway's, so either can use the other's file.
    this.fingerprint = sshFingerprint(hostKey(options.hostKeyFile).key.getPublicSSH());
    this.log = options.log ?? (() => {});
    this.relay = options.relay ? { current: { state: 'connecting' } } : null;
    this.dir = mkdtempSync(join(tmpdir(), 'workspace-sshgate-'));
    this.socket = join(this.dir, 'authz.sock');
    this.authz = createServer((req, res) => void this.handle(req, res));
  }

  async start(): Promise<number> {
    await new Promise<void>((resolve, reject) => {
      this.authz.once('error', reject);
      this.authz.listen(this.socket, () => {
        this.authz.off('error', reject);
        resolve();
      });
    });
    this.port = this.options.port;
    return this.spawn();
  }

  async close(): Promise<void> {
    this.closing = true;
    if (this.restartTimer) clearTimeout(this.restartTimer);
    const child = this.child;
    if (child && child.exitCode === null && child.signalCode === null) {
      const exited = new Promise((resolve) => child.once('exit', resolve));
      child.kill('SIGTERM');
      const kill = setTimeout(() => child.kill('SIGKILL'), 3000);
      await exited;
      clearTimeout(kill);
    }
    this.authz.closeAllConnections();
    await new Promise<void>((resolve) => this.authz.close(() => resolve()));
    rmSync(this.dir, { recursive: true, force: true });
  }

  closeUser(userId: string): void {
    this.emit({ kind: 'user', id: userId });
  }

  closeKey(keyId: string): void {
    this.emit({ kind: 'key', id: keyId });
  }

  private emit(event: Event) {
    for (const send of this.subscribers) send(event);
  }

  /** Start sshgate; resolves with the port it listens on. */
  private spawn(): Promise<number> {
    const { options } = this;
    const up = options.upstream();
    const args = [
      '--log-json',
      '--listen',
      `${options.host ?? '0.0.0.0'}:${this.port}`,
      '--host-key',
      options.hostKeyFile,
      '--upstream',
      `${up.host.includes(':') ? `[${up.host}]` : up.host}:${up.port}`,
      '--auth-socket',
      this.socket,
    ];
    // In a container the server runs unprivileged; as root (a test machine, say) sshgate
    // needs telling.
    if (process.getuid?.() === 0) args.push('--allow-root');
    if (options.relay) {
      const keyFile = join(this.dir, 'relay-key');
      writeFileSync(keyFile, options.relay.key, { mode: 0o600 });
      args.push(
        '--relay-host',
        options.relay.host,
        '--relay-port',
        String(options.relay.port),
        '--relay-user',
        options.relay.user,
        '--relay-key',
        keyFile,
        '--relay-fingerprint',
        options.relay.fingerprint,
        '--relay-remote-port',
        String(options.relay.remotePort),
      );
    }
    const child = spawn(options.bin, args, { stdio: ['pipe', 'ignore', 'pipe'] });
    this.child = child;
    if (this.relay) this.relay.current = { state: 'connecting' };
    child.stdin!.end(`${this.secret.toString('hex')}\n`);

    return new Promise<number>((resolve, reject) => {
      let started = false;
      const timer = setTimeout(() => {
        if (started) return;
        child.kill('SIGKILL');
        reject(new Error('sshgate did not start listening in time'));
      }, START_TIMEOUT_MS);
      const lines = createInterface({ input: child.stderr! });
      lines.on('line', (line) => {
        const entry = this.readLine(line);
        if (!started && entry?.msg === 'ssh gateway listening' && typeof entry.addr === 'string') {
          started = true;
          clearTimeout(timer);
          this.port = Number(entry.addr.slice(entry.addr.lastIndexOf(':') + 1));
          this.backoff = 1000;
          resolve(this.port);
        }
      });
      child.once('error', (error) => {
        clearTimeout(timer);
        if (!started) reject(new Error(`sshgate: ${error.message}`));
      });
      child.once('exit', (code, signal) => {
        clearTimeout(timer);
        if (!started) {
          reject(new Error(`sshgate stopped before listening (${signal ?? `exit ${code}`})`));
          return;
        }
        this.log('ssh gateway stopped', { code, signal });
        this.scheduleRestart();
      });
    });
  }

  /** Start sshgate again after the backoff (doubling each time it fails, up to 30 s). */
  private scheduleRestart() {
    if (this.closing) return;
    this.log('ssh gateway starting again', { inMs: this.backoff });
    this.restartTimer = setTimeout(() => {
      this.spawn().catch((error: unknown) => {
        this.log('ssh gateway did not start', { err: String(error) });
        this.scheduleRestart();
      });
    }, this.backoff);
    this.backoff = Math.min(this.backoff * 2, MAX_BACKOFF_MS);
  }

  /** One line of sshgate's log: passed on, and read for the relay's state. */
  private readLine(line: string): Record<string, unknown> | null {
    let entry: Record<string, unknown>;
    try {
      entry = JSON.parse(line) as Record<string, unknown>;
    } catch {
      if (line.trim()) this.log('sshgate', { line });
      return null;
    }
    const { msg, time: _time, level: _level, ...details } = entry;
    if (typeof msg !== 'string') return null;
    if (this.relay) {
      if (msg === 'ssh relay connected') this.relay.current = { state: 'connected' };
      if (msg === 'ssh relay offline')
        this.relay.current = { state: 'offline', error: String(entry.error ?? 'offline') };
    }
    this.log(msg, details);
    return entry;
  }

  // ---- The authorizer, sshgate's questions (the server side of native/go/sshgate/authz).

  /** The request's nonce if its time, nonce and MAC are right and the nonce is new. */
  private authentic(req: IncomingMessage, path: string, body: Buffer): string | null {
    const ts = String(req.headers['sshgate-time'] ?? '');
    const nonce = String(req.headers['sshgate-nonce'] ?? '');
    const sec = /^\d{1,12}$/.test(ts) ? Number(ts) : NaN;
    if (!Number.isFinite(sec) || Math.abs(Date.now() / 1000 - sec) > MAX_SKEW_S) return null;
    if (!/^[0-9a-f]{32}$/.test(nonce)) return null;
    const want = frameMac(this.secret, 'sshgate-req-v1', ts, nonce, req.method ?? '', path, body);
    if (!macOk(want, req.headers['sshgate-mac'] as string | undefined)) return null;
    const now = Date.now();
    for (const [n, at] of this.seen) if (now - at > 2 * MAX_SKEW_S * 1000) this.seen.delete(n);
    if (this.seen.has(nonce)) return null;
    this.seen.set(nonce, now);
    return nonce;
  }

  private answer(res: ServerResponse, nonce: string, status: number, out: unknown) {
    const body = Buffer.from(JSON.stringify(out));
    res.writeHead(status, {
      'content-type': 'application/json',
      'sshgate-mac': frameMac(this.secret, 'sshgate-res-v1', nonce, String(status), body).toString(
        'hex',
      ),
    });
    res.end(body);
  }

  private async handle(req: IncomingMessage, res: ServerResponse) {
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of req as AsyncIterable<Buffer>) {
      size += chunk.length;
      if (size > MAX_BODY) {
        res.writeHead(413).end();
        return;
      }
      chunks.push(chunk);
    }
    const body = Buffer.concat(chunks);
    const path = (req.url ?? '').split('?')[0]!;
    if (req.method === 'GET' && path === '/v1/events' && body.length === 0) {
      const nonce = this.authentic(req, path, body);
      if (!nonce) return void res.writeHead(401).end();
      return this.events(res, nonce);
    }
    if (req.method !== 'POST') return void res.writeHead(405).end();
    const nonce = this.authentic(req, path, body);
    if (!nonce) return void res.writeHead(401).end();
    let input: { fingerprint?: unknown; id?: unknown; tokenHash?: unknown };
    try {
      input = JSON.parse(body.toString('utf8')) as typeof input;
    } catch {
      return this.answer(res, nonce, 400, {});
    }
    const str = (v: unknown) => (typeof v === 'string' && v.length <= 200 ? v : '');
    // Key ids are UUIDs: anything else is no key (Postgres would refuse it, not find nothing).
    const keyId = (v: unknown) =>
      typeof v === 'string' &&
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v)
        ? v
        : null;
    const { sshKeys, teams } = this.options.store;
    try {
      switch (path) {
        case '/v1/keys/by-fingerprint':
          return this.answer(res, nonce, 200, {
            key: await this.key(await sshKeys.byFingerprint(str(input.fingerprint))),
          });
        case '/v1/keys/by-id': {
          const id = keyId(input.id);
          return this.answer(res, nonce, 200, {
            key: id ? await this.key(await sshKeys.byId(id)) : null,
          });
        }
        case '/v1/invites/lookup': {
          const hash = str(input.tokenHash);
          if (!/^[0-9a-f]{64}$/.test(hash)) return this.answer(res, nonce, 400, {});
          const invite = await teams.inviteByHash(Buffer.from(hash, 'hex'));
          return this.answer(res, nonce, 200, {
            invite: invite ? { id: invite.id, status: invite.status } : null,
          });
        }
        case '/v1/keys/touch': {
          const id = keyId(input.id);
          if (id) await sshKeys.touch(id);
          return this.answer(res, nonce, 200, {});
        }
        default:
          return this.answer(res, nonce, 404, {});
      }
    } catch (error) {
      this.log('ssh gateway lookup failed', { err: String(error) });
      return this.answer(res, nonce, 500, {});
    }
  }

  private async key(key: Awaited<ReturnType<PgStore['sshKeys']['byId']>>) {
    if (!key) return null;
    return {
      id: key.id,
      userId: key.userId,
      publicKey: key.publicKey,
      allowed: await this.options.store.sshKeys.mayConnect(key.userId),
    };
  }

  private events(res: ServerResponse, nonce: string) {
    res.writeHead(200, { 'content-type': 'application/x-ndjson' });
    let seq = 0;
    const send = (kind: string, id: string) => {
      seq++;
      const mac = frameMac(this.secret, 'sshgate-evt-v1', nonce, String(seq), kind, id);
      res.write(`${JSON.stringify({ seq, kind, id, mac: mac.toString('hex') })}\n`);
    };
    const onEvent = (event: Event) => send(event.kind, event.id);
    this.subscribers.add(onEvent);
    send('ping', '');
    const ping = setInterval(() => send('ping', ''), PING_MS);
    ping.unref();
    res.on('close', () => {
      clearInterval(ping);
      this.subscribers.delete(onEvent);
    });
  }
}
