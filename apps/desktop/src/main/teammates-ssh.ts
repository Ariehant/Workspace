/**
 * Teammates over SSH on the server set up here (Settings → Sync → Teammates over SSH): the
 * gateway's settings go to the server (`LocalServer.setSsh`), and, when asked, the home router
 * forwards the port to this computer by UPnP. Routers drop a mapping when its lease ends, so it's
 * renewed every half hour while the app runs (in the tray too). When the app isn't running the
 * mapping lapses within the hour; a port forwarded by hand on the router stays.
 *
 * With no address given for teammates, a public outside address from the router is used. A
 * private or carrier-grade NAT one (100.64.0.0/10) can't be reached from the internet: the UI says
 * so and points to a manual port forward or a VPS relay.
 */
import type { SqliteStore } from '@workspace/storage-local';
import type {
  LocalServerSsh,
  RelayCheck,
  RemoteSetup,
  Result,
  TeammatesRelay,
  TeammatesSsh,
} from '../shared/ipc';
import { checkRelay, removeRelayCommand, setUpRelay, type RelaySettings } from './relay-setup';
import { sshProblem, type LocalServer } from './server-setup';
import * as upnp from './upnp';

const SETTING = 'server.ssh.upnp';
const LEASE_SECONDS = 3600;
const RENEW_MS = 30 * 60_000;

type Router = TeammatesSsh['router'];
const OFF: Router = {
  state: 'off',
  externalAddress: null,
  kind: null,
  localAddress: null,
  error: null,
};

export interface TeammatesSshDeps {
  store: Pick<SqliteStore, 'getSetting' | 'setSetting'>;
  server: Pick<LocalServer, 'ssh' | 'setSsh' | 'relay' | 'setRelay'>;
  /** The UPnP client (tests give a fake). */
  upnp?: Pick<typeof upnp, 'discover' | 'externalAddress' | 'addMapping' | 'removeMapping'>;
  /** The VPS side of the relay (tests give a fake). */
  relay?: { setUp: typeof setUpRelay; check: typeof checkRelay };
  renewMs?: number;
}

export class TeammatesSshControl {
  private router: Router = OFF;
  private timer: ReturnType<typeof setInterval> | null = null;
  /** The external port mapped last (to remove it when it changes or goes off). */
  private mapped: { gateway: upnp.Gateway; port: number } | null = null;
  private readonly upnp: NonNullable<TeammatesSshDeps['upnp']>;
  private readonly vps: NonNullable<TeammatesSshDeps['relay']>;

  constructor(private readonly deps: TeammatesSshDeps) {
    this.upnp = deps.upnp ?? upnp;
    this.vps = deps.relay ?? { setUp: setUpRelay, check: checkRelay };
  }

  private get upnpOn(): boolean {
    return this.deps.store.getSetting<boolean>(SETTING) === true;
  }

  async get(): Promise<TeammatesSsh> {
    const [ssh, relay] = await Promise.all([this.deps.server.ssh(), this.deps.server.relay()]);
    return {
      ...ssh,
      upnp: this.upnpOn,
      router: ssh.enabled && this.upnpOn ? this.router : OFF,
      relay: relay && shown(relay),
    };
  }

  /**
   * Set up the relay on a VPS (its login is used once, not kept) and give it to the server. A
   * relay set up before is replaced, its lines taken out of the VPS's `authorized_keys`.
   */
  async setRelay(setup: RemoteSetup): Promise<Result<{ ssh: TeammatesSsh; applied: boolean }>> {
    const before = await this.deps.server.relay();
    const made = await this.vps.setUp(
      setup,
      before && before.host === setup.host ? before.id : null,
    );
    if ('error' in made) return made;
    const result = await this.deps.server.setRelay(made.ok);
    if ('error' in result) return result;
    return { ok: { ssh: await this.get(), applied: result.ok.applied } };
  }

  /**
   * Stop using the relay. Its keys stay in the VPS's `authorized_keys` (this computer doesn't
   * keep that login): `command` takes them out there.
   */
  async removeRelay(): Promise<
    Result<{ ssh: TeammatesSsh; applied: boolean; command: string | null }>
  > {
    const before = await this.deps.server.relay();
    const result = await this.deps.server.setRelay(null);
    if ('error' in result) return result;
    return {
      ok: {
        ssh: await this.get(),
        applied: result.ok.applied,
        command: before ? removeRelayCommand(before.id) : null,
      },
    };
  }

  /** Whether the server's gateway answers through the relay, going the teammates' way. */
  async checkRelay(): Promise<RelayCheck | null> {
    const relay = await this.deps.server.relay();
    return relay ? this.vps.check(relay) : null;
  }

  /** At start: renew the mapping of a server that has teammates over SSH on. */
  async start(): Promise<void> {
    const ssh = await this.deps.server.ssh();
    if (ssh.enabled && this.upnpOn) await this.map(ssh);
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  async set(value: unknown): Promise<Result<{ ssh: TeammatesSsh; applied: boolean }>> {
    const next = parseSsh(value);
    if (!next) return { error: 'Those settings aren’t valid.' };
    const problem = sshProblem(next);
    if (problem) return { error: problem };
    this.deps.store.setSetting(SETTING, next.upnp);
    let publicHost = next.publicHost.trim();
    if (next.enabled && next.upnp) {
      await this.map(next);
      // No address given: the router's own, when the internet can reach it.
      if (!publicHost && this.router.kind === 'public' && this.router.externalAddress) {
        publicHost = this.router.externalAddress;
      }
    } else {
      await this.unmap();
    }
    const result = await this.deps.server.setSsh({
      enabled: next.enabled,
      listenPort: next.listenPort,
      publicHost,
      publicPort: next.publicPort,
    });
    if ('error' in result) return result;
    return { ok: { ssh: await this.get(), applied: result.ok.applied } };
  }

  /** Ask the router to forward the public port to the gateway here, and keep it renewed. */
  private async map(ssh: LocalServerSsh): Promise<void> {
    this.router = { ...OFF, state: 'mapping' };
    try {
      const gateway = await this.upnp.discover();
      if (!gateway) {
        this.router = {
          ...OFF,
          state: 'failed',
          error: 'No router answered. UPnP may be off on it: forward the port by hand.',
        };
        return;
      }
      if (this.mapped && this.mapped.port !== ssh.publicPort) await this.unmap();
      const fault = await this.upnp.addMapping(
        gateway,
        ssh.publicPort,
        ssh.listenPort,
        LEASE_SECONDS,
      );
      const externalAddress = await this.upnp.externalAddress(gateway).catch(() => null);
      const kind = externalAddress ? upnp.classify(externalAddress) : null;
      if (fault) {
        this.router = {
          state: 'failed',
          externalAddress,
          kind,
          localAddress: gateway.localAddress,
          error: `The router refused: ${fault}. Forward the port by hand.`,
        };
        return;
      }
      this.mapped = { gateway, port: ssh.publicPort };
      this.router = {
        state: 'mapped',
        externalAddress,
        kind,
        localAddress: gateway.localAddress,
        error: null,
      };
      this.timer ??= setInterval(() => void this.renew(), this.deps.renewMs ?? RENEW_MS);
      this.timer.unref?.();
    } catch (error) {
      this.router = {
        ...OFF,
        state: 'failed',
        error: `The router didn’t answer properly (${(error as Error).message}). Forward the port by hand.`,
      };
    }
  }

  private async renew(): Promise<void> {
    const ssh = await this.deps.server.ssh();
    if (!ssh.enabled || !this.upnpOn) {
      await this.unmap();
      return;
    }
    await this.map(ssh);
  }

  private async unmap(): Promise<void> {
    this.stop();
    const mapped = this.mapped;
    this.mapped = null;
    this.router = OFF;
    if (mapped) await this.upnp.removeMapping(mapped.gateway, mapped.port);
  }
}

/** The relay as Settings shows it (no keys). */
const shown = (relay: RelaySettings): TeammatesRelay => ({
  host: relay.host,
  port: relay.port,
  user: relay.user,
  fingerprint: relay.fingerprint,
  remotePort: relay.remotePort,
});

const isPort = (n: unknown): n is number =>
  typeof n === 'number' && Number.isInteger(n) && n >= 1 && n <= 65535;

/** The settings from the renderer, or null. */
export function parseSsh(value: unknown): (LocalServerSsh & { upnp: boolean }) | null {
  if (!value || typeof value !== 'object') return null;
  const v = value as Record<string, unknown>;
  if (typeof v.enabled !== 'boolean' || typeof v.upnp !== 'boolean') return null;
  if (!isPort(v.listenPort) || !isPort(v.publicPort)) return null;
  if (typeof v.publicHost !== 'string' || v.publicHost.length > 253) return null;
  return {
    enabled: v.enabled,
    listenPort: v.listenPort,
    publicHost: v.publicHost,
    publicPort: v.publicPort,
    upnp: v.upnp,
  };
}
