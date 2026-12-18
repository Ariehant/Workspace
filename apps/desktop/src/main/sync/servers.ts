/**
 * The servers a workspace has signed in to (`sync.servers`), so switching between them needs no
 * address or password: each keeps its account, and, while it isn't the current one, its sign-in
 * (the current one's is `sync.token`). A server's machine can also be reached over SSH
 * (`remote-server.ts`): how, and the app's key for it.
 *
 * Secrets are sealed with the system keyring like the sign-in (`secrets.ts`); without one they're
 * held for this run only. A `sync.` setting, so backups leave all of it out.
 */
import { randomUUID } from 'node:crypto';
import type { TunnelRelay } from './ssh-tunnel';
import type { RemoteAccess } from '../remote-server';
import {
  readSecret,
  sealSecret,
  type Keyring,
  type SecretPolicy,
  type StoredSecret,
} from '../secrets';
import type { Account } from './api';

export const SERVERS = 'sync.servers';

export interface StoredServer {
  id: string;
  url: string;
  account: Account | null;
  /** Its sign-in, while it isn't the current server. */
  token: StoredSecret | null;
  /** How to reach its machine over SSH. */
  remote: RemoteAccess | null;
  /** The app's own SSH key for that machine (not for a key file). */
  key: StoredSecret | null;
  /**
   * Reached over SSH, through its gateway (joined with an invite code): where, and the address
   * on this computer that stands for it (`url` is `http://127.0.0.1:<localPort>`).
   */
  ssh?: SshRoute | null;
  /** This computer's key for that gateway. */
  tunnelKey?: StoredSecret | null;
  /** The invite's join key for the relay (when the gateway is reached through a VPS). */
  relayKey?: StoredSecret | null;
  /** The workspace synced with it, and whose it is (from the invite code, or the server). */
  workspace?: ServerWorkspace | null;
}

export interface ServerWorkspace {
  name: string;
  /** The owner's name (null when the server didn't say). */
  owner: string | null;
}

export interface SshRoute {
  /** The gateway's address ('' when it's reached only through `relay`). */
  host: string;
  port: number;
  fingerprint: string;
  localPort: number;
  /** Through a VPS of the server owner's. */
  relay?: TunnelRelay | null;
}

type Secret = 'token' | 'key' | 'tunnelKey' | 'relayKey';

interface Settings {
  getSetting<T>(key: string): T | undefined;
  setSetting(key: string, value: unknown): void;
}

export class SavedServers {
  /** Secrets held for this run (no keyring to seal them with). */
  private readonly memory = new Map<string, string>();

  constructor(
    private readonly settings: Settings,
    private readonly keyring: Keyring,
    private readonly policy: () => SecretPolicy,
  ) {}

  list(): StoredServer[] {
    const saved = this.settings.getSetting<StoredServer[]>(SERVERS);
    return Array.isArray(saved) ? saved.filter((s) => s && typeof s.url === 'string') : [];
  }

  private save(servers: StoredServer[]) {
    this.settings.setSetting(SERVERS, servers);
  }

  find(id: string): StoredServer | null {
    return this.list().find((s) => s.id === id) ?? null;
  }

  byUrl(url: string): StoredServer | null {
    return this.list().find((s) => s.url === url) ?? null;
  }

  /** Remember a server signed in to (its account is the latest one used there). */
  remember(url: string, account: Account | null): StoredServer {
    const servers = this.list();
    const found = servers.find((s) => s.url === url);
    if (found) {
      if (account) found.account = { id: account.id, email: account.email, name: account.name };
      this.save(servers);
      return found;
    }
    const added: StoredServer = {
      id: randomUUID(),
      url,
      account: account ? { id: account.id, email: account.email, name: account.name } : null,
      token: null,
      remote: null,
      key: null,
    };
    this.save([...servers, added]);
    return added;
  }

  update(id: string, change: Partial<Omit<StoredServer, 'id' | 'url'>>) {
    this.save(this.list().map((s) => (s.id === id ? { ...s, ...change } : s)));
  }

  remove(id: string) {
    this.memory.delete(`${id}:token`);
    this.memory.delete(`${id}:key`);
    this.memory.delete(`${id}:tunnelKey`);
    this.memory.delete(`${id}:relayKey`);
    this.save(this.list().filter((s) => s.id !== id));
  }

  /** A server's kept secret (null: none, or the keyring can't read it now). */
  secret(id: string, kind: Secret): string | null {
    const held = this.memory.get(`${id}:${kind}`);
    if (held !== undefined) return held;
    const server = this.find(id);
    if (!server) return null;
    const policy = this.policy();
    const { secret, action } = readSecret(this.keyring, policy, server[kind] ?? null);
    if (secret === null) return null;
    if (action === 'reseal') this.update(id, { [kind]: sealSecret(this.keyring, policy, secret) });
    if (action === 'delete') {
      this.update(id, { [kind]: null });
      this.memory.set(`${id}:${kind}`, secret);
    }
    return secret;
  }

  setSecret(id: string, kind: Secret, secret: string | null) {
    const sealed = secret === null ? null : sealSecret(this.keyring, this.policy(), secret);
    if (secret !== null && !sealed) this.memory.set(`${id}:${kind}`, secret);
    else this.memory.delete(`${id}:${kind}`);
    this.update(id, { [kind]: sealed });
  }
}
