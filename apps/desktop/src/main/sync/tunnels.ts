/**
 * The SSH tunnels to saved servers reached over SSH (`ssh-tunnel.ts`): the current server's
 * runs while the app does, at the fixed local address saved for it.
 */
import type { SavedServers } from './servers';
import { SshTunnel, type TunnelState } from './ssh-tunnel';

export class ServerTunnels {
  private readonly tunnels = new Map<string, SshTunnel>();

  constructor(
    private readonly servers: SavedServers,
    private readonly changed: () => void,
  ) {}

  /** How the tunnel to a saved server stands (null: none running). */
  state(id: string): TunnelState | null {
    return this.tunnels.get(id)?.current ?? null;
  }

  /** The tunnel for the server at `url`, started if it's reached over SSH (else null). */
  async ensure(url: string): Promise<SshTunnel | null> {
    const server = this.servers.byUrl(url);
    if (!server?.ssh) return null;
    const running = this.tunnels.get(server.id);
    if (running) return running;
    const privateKey = this.servers.secret(server.id, 'tunnelKey');
    if (!privateKey) return null;
    const { relay, ...direct } = server.ssh;
    const relayKey = relay ? this.servers.secret(server.id, 'relayKey') : null;
    if (relay && !relayKey) return null;
    const target = { ...direct, relay: relay && relayKey ? { ...relay, key: relayKey } : null };
    const tunnel = new SshTunnel(target, { kind: 'key', privateKey }, () => this.changed());
    this.tunnels.set(server.id, tunnel);
    try {
      await tunnel.listen(server.ssh.localPort);
    } catch (error) {
      this.tunnels.delete(server.id);
      tunnel.stop();
      console.warn(`ssh: can’t listen on 127.0.0.1:${server.ssh.localPort}:`, error);
      return null;
    }
    return tunnel;
  }

  /** Keep a tunnel made elsewhere (joining) for this saved server. */
  adopt(id: string, tunnel: SshTunnel) {
    this.tunnels.get(id)?.stop();
    this.tunnels.set(id, tunnel);
  }

  stop(id: string) {
    this.tunnels.get(id)?.stop();
    this.tunnels.delete(id);
  }

  /** Stop every tunnel but the one to `url` (switched to another server). */
  stopOthers(url: string | null) {
    const keep = url ? this.servers.byUrl(url)?.id : undefined;
    for (const id of [...this.tunnels.keys()]) if (id !== keep) this.stop(id);
  }

  stopAll() {
    this.stopOthers(null);
  }
}
