import { describe, expect, it, vi } from 'vitest';
import type { LocalServerSsh, RemoteSetup } from '../shared/ipc';
import type { RelaySettings } from './relay-setup';
import { sshProblem } from './server-setup';
import { TeammatesSshControl, parseSsh } from './teammates-ssh';
import type { Gateway } from './upnp';

const GATEWAY: Gateway = {
  controlUrl: 'http://192.168.1.1:5000/ctl',
  service: 'urn:schemas-upnp-org:service:WANIPConnection:1',
  localAddress: '192.168.1.20',
};

/** A settings store, a server that keeps what it's given, and a router. */
function setup(router: { gateway?: Gateway | null; external?: string; fault?: string | null }) {
  const settings = new Map<string, unknown>();
  let saved: LocalServerSsh = {
    enabled: false,
    listenPort: 2222,
    publicHost: '',
    publicPort: 2222,
  };
  let relay: RelaySettings | null = null;
  const server = {
    ssh: vi.fn(async () => saved),
    setSsh: vi.fn(async (next: LocalServerSsh) => {
      saved = next;
      return { ok: { applied: true } } as const;
    }),
    relay: vi.fn(async () => relay),
    setRelay: vi.fn(async (next: RelaySettings | null) => {
      relay = next;
      return { ok: { applied: false } } as const;
    }),
  };
  let made = 0;
  const vps = {
    setUp: vi.fn(
      async (login: RemoteSetup): Promise<{ ok: RelaySettings } | { error: string }> => ({
        ok: {
          id: `relay${++made}`,
          host: login.host,
          port: login.port,
          user: login.username,
          fingerprint: `SHA256:${login.fingerprint}`,
          remotePort: 40_000 + made,
          key: 'relay key',
          joinKey: 'join key',
        },
      }),
    ),
    check: vi.fn(async () => ({ state: 'connected' }) as const),
  };
  const upnp = {
    discover: vi.fn(async () => (router.gateway === undefined ? GATEWAY : router.gateway)),
    externalAddress: vi.fn(async () => router.external ?? '198.51.100.4'),
    addMapping: vi.fn(async () => router.fault ?? null),
    removeMapping: vi.fn(async () => {}),
  };
  const control = new TeammatesSshControl({
    store: {
      getSetting: <T>(key: string) => settings.get(key) as T | undefined,
      setSetting: (key: string, value: unknown) => void settings.set(key, value),
    } as never,
    server: server as never,
    upnp,
    relay: vps,
    renewMs: 20,
  });
  return { control, server, upnp, vps };
}

const on = { enabled: true, listenPort: 2222, publicHost: '', publicPort: 22022, upnp: true };

describe('teammates over SSH', () => {
  it('maps the port on the router and uses its public address for teammates', async () => {
    const { control, server, upnp } = setup({});
    const result = await control.set(on);
    expect(upnp.addMapping).toHaveBeenCalledWith(GATEWAY, 22022, 2222, 3600);
    expect(server.setSsh).toHaveBeenCalledWith({
      enabled: true,
      listenPort: 2222,
      publicHost: '198.51.100.4',
      publicPort: 22022,
    });
    expect('ok' in result && result.ok.ssh.router).toEqual({
      state: 'mapped',
      externalAddress: '198.51.100.4',
      kind: 'public',
      localAddress: '192.168.1.20',
      error: null,
    });
    // Renewed while it's on.
    await vi.waitFor(() => expect(upnp.addMapping.mock.calls.length).toBeGreaterThan(2));
    // Off: the mapping goes, and renewing stops.
    await control.set({ ...on, enabled: false });
    expect(upnp.removeMapping).toHaveBeenCalledWith(GATEWAY, 22022);
    const calls = upnp.addMapping.mock.calls.length;
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(upnp.addMapping.mock.calls.length).toBe(calls);
    expect((await control.get()).router.state).toBe('off');
  });

  it('keeps an address given by hand, and says when the internet can’t reach the router', async () => {
    const { control, server } = setup({ external: '100.72.1.9' });
    const result = await control.set({ ...on, publicHost: 'home.example.net' });
    expect(server.setSsh.mock.calls[0]![0].publicHost).toBe('home.example.net');
    expect('ok' in result && result.ok.ssh.router.kind).toBe('cgnat');
    control.stop();
  });

  it('says why when there is no router or it refuses', async () => {
    const none = setup({ gateway: null });
    const a = await none.control.set(on);
    expect('ok' in a && a.ok.ssh.router).toMatchObject({ state: 'failed', error: /No router/ });
    // No public address found: none is put in invite codes.
    expect(none.server.setSsh.mock.calls[0]![0].publicHost).toBe('');

    const refused = setup({ fault: 'ConflictInMappingEntry' });
    const b = await refused.control.set(on);
    expect('ok' in b && b.ok.ssh.router).toMatchObject({
      state: 'failed',
      error: /ConflictInMappingEntry/,
      localAddress: '192.168.1.20',
    });
  });

  it('asks the router only when UPnP is on', async () => {
    const { control, upnp, server } = setup({});
    await control.set({ ...on, upnp: false, publicHost: '203.0.113.7' });
    expect(upnp.discover).not.toHaveBeenCalled();
    expect(server.setSsh).toHaveBeenCalled();
    expect((await control.get()).router.state).toBe('off');
  });

  it('checks what the renderer sends', async () => {
    expect(parseSsh({ ...on, listenPort: 0 })).toBeNull();
    expect(parseSsh({ ...on, upnp: 'yes' })).toBeNull();
    expect(parseSsh(null)).toBeNull();
    expect(sshProblem({ ...on, publicHost: '-oProxyCommand=x' })).toMatch(/host name/);
    expect(sshProblem({ ...on, publicHost: 'a b' })).toMatch(/host name/);
    expect(sshProblem({ ...on, publicPort: 70000 })).toMatch(/port teammates use/);
    expect(sshProblem({ ...on, publicHost: '[2001:db8::1]' })).toBeNull();
    const { control, server } = setup({});
    expect(await control.set({ ...on, publicHost: 'bad host' })).toEqual({
      error: 'The address teammates use must be a host name or IP address.',
    });
    expect(server.setSsh).not.toHaveBeenCalled();
  });

  it('sets up a relay on a VPS, replaces it there, and stops using it', async () => {
    const { control, server, vps } = setup({});
    expect((await control.get()).relay).toBeNull();
    expect(await control.checkRelay()).toBeNull();
    const login: RemoteSetup = {
      host: 'vps.example.com',
      port: 22,
      username: 'root',
      fingerprint: 'abc',
      auth: { kind: 'password', password: 'secret' },
    };
    const result = await control.setRelay(login);
    expect(vps.setUp).toHaveBeenLastCalledWith(login, null);
    expect('ok' in result && result.ok).toEqual({
      applied: false,
      ssh: expect.objectContaining({
        // No keys reach the window.
        relay: {
          host: 'vps.example.com',
          port: 22,
          user: 'root',
          fingerprint: 'SHA256:abc',
          remotePort: 40_001,
        },
      }),
    });
    expect(server.setRelay).toHaveBeenLastCalledWith(
      expect.objectContaining({ id: 'relay1', key: 'relay key', joinKey: 'join key' }),
    );
    expect(await control.checkRelay()).toEqual({ state: 'connected' });
    // Again on the same VPS: the earlier relay's lines are taken out there.
    await control.setRelay(login);
    expect(vps.setUp).toHaveBeenLastCalledWith(login, 'relay1');
    // On another VPS the first one's lines can't be reached: they stay (Remove gives the command).
    await control.setRelay({ ...login, host: 'other.example.com' });
    expect(vps.setUp).toHaveBeenLastCalledWith({ ...login, host: 'other.example.com' }, null);
    const removed = await control.removeRelay();
    expect('ok' in removed && removed.ok.command).toBe(
      "sed -i '/workspace-relay-relay3/d' ~/.ssh/authorized_keys",
    );
    expect('ok' in removed && removed.ok.ssh.relay).toBeNull();
    expect(server.setRelay).toHaveBeenLastCalledWith(null);
  });

  it('keeps the server as it was when the VPS can’t be set up', async () => {
    const { control, server, vps } = setup({});
    vps.setUp.mockResolvedValueOnce({ error: 'The relay needs OpenSSH 7.8 or later.' });
    const result = await control.setRelay({
      host: 'old.example.com',
      port: 22,
      username: 'root',
      fingerprint: 'abc',
      auth: { kind: 'key', path: '~/.ssh/id_ed25519' },
    });
    expect(result).toEqual({ error: 'The relay needs OpenSSH 7.8 or later.' });
    expect(server.setRelay).not.toHaveBeenCalled();
  });
});
