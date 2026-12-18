/**
 * Saved servers' machines over SSH (`remote-server.ts`), for Settings → Sync: set up access,
 * the status, Start / Stop / Restart, and forgetting it. What's kept goes with the saved server
 * (`servers.ts`).
 */
import type { LocalServerAction, RemoteServerInfo, RemoteSetup, Result } from '../../shared/ipc';
import {
  checkRemote,
  controlRemote,
  hostFingerprint,
  removeKey,
  setUpRemote,
} from '../remote-server';
import type { SavedServers } from './servers';

export class ServerMachines {
  /** When each was first seen up but not answering (for "Not answering" after 3 minutes). */
  private readonly upSince = new Map<string, number | null>();

  constructor(
    private readonly servers: SavedServers,
    private readonly changed: () => void,
  ) {}

  probe(host: string, port: number) {
    return hostFingerprint({ host, port });
  }

  async setup(id: string, setup: RemoteSetup): Promise<Result<{ project: string }>> {
    if (!this.servers.find(id)) return { error: 'That server isn’t saved here.' };
    const result = await setUpRemote(setup);
    if ('error' in result) return result;
    const { access, privateKey } = result.ok;
    this.servers.update(id, { remote: access });
    this.servers.setSecret(id, 'key', privateKey);
    this.upSince.delete(id);
    this.changed();
    return { ok: { project: access.project } };
  }

  async check(id: string): Promise<Result<RemoteServerInfo>> {
    const server = this.servers.find(id);
    if (!server?.remote) return { error: 'Set up SSH access to its machine first.' };
    const info = await checkRemote(
      server.remote,
      this.servers.secret(id, 'key'),
      server.url,
      this.upSince.get(id) ?? null,
    );
    this.upSince.set(id, info.upSince);
    return { ok: { state: info.state, detail: info.detail } };
  }

  async control(id: string, action: LocalServerAction): Promise<Result> {
    const server = this.servers.find(id);
    if (!server?.remote) return { error: 'Set up SSH access to its machine first.' };
    const result = await controlRemote(server.remote, this.servers.secret(id, 'key'), action);
    if ('ok' in result) this.upSince.delete(id);
    return result;
  }

  /** Forget the access; the app's key comes out of the account's authorized_keys if it can. */
  async forget(id: string): Promise<Result<{ keyRemoved: boolean }>> {
    const server = this.servers.find(id);
    if (!server?.remote) return { ok: { keyRemoved: false } };
    const key = this.servers.secret(id, 'key');
    const removed = key && !server.remote.keyPath ? await removeKey(server.remote, key) : null;
    this.servers.update(id, { remote: null });
    this.servers.setSecret(id, 'key', null);
    this.upSince.delete(id);
    this.changed();
    return { ok: { keyRemoved: !!removed && 'ok' in removed } };
  }
}
