import { createHash } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import { connect as tcpConnect, type AddressInfo } from 'node:net';
import ssh2, { type Connection } from 'ssh2';
import { afterEach, describe, expect, it } from 'vitest';
import { SshTunnel, type TunnelState } from './ssh-tunnel';

const { Server: SshServer, utils } = ssh2;

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** A stand-in gateway: the invite `good-token`, or `key`; forwards to `workspace` only. */
async function gateway(key: string) {
  const host = utils.generateKeyPairSync('ed25519');
  const hostKey = utils.parseKey(host.private) as ssh2.ParsedKey;
  const fingerprint = `SHA256:${createHash('sha256').update(hostKey.getPublicSSH()).digest('base64').replace(/=+$/, '')}`;
  const allowed = (utils.parseKey(key) as ssh2.ParsedKey).getPublicSSH();
  const http: Server = createServer((req, res) => res.end(`hello ${req.url}`));
  await new Promise<void>((r) => http.listen(0, '127.0.0.1', r));
  const httpPort = (http.address() as AddressInfo).port;
  const clients = new Set<Connection>();
  const server = new SshServer({ hostKeys: [host.private] }, (client) => {
    clients.add(client);
    client.on('close', () => clients.delete(client));
    client.on('error', () => {});
    client.on('authentication', (ctx) => {
      if (ctx.method === 'password' && ctx.username === 'invite' && ctx.password === 'good-token')
        return ctx.accept();
      if (ctx.method === 'publickey' && ctx.key.data.equals(allowed)) return ctx.accept();
      ctx.reject(['password', 'publickey']);
    });
    client.on('ready', () => {
      client.on('tcpip', (accept, reject, info) => {
        if (info.destIP !== 'workspace') return reject();
        const socket = tcpConnect(httpPort, '127.0.0.1', () => {
          const channel = accept();
          channel.pipe(socket).pipe(channel);
        });
      });
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as AddressInfo).port;
  cleanups.push(
    () => new Promise((r) => http.close(r)),
    () => new Promise((r) => server.close(r)),
    () => clients.forEach((c) => c.end()),
  );
  return { port, fingerprint, dropAll: () => clients.forEach((c) => c.end()) };
}

/**
 * A stand-in relay (a VPS): signs in the join key only, and opens only its loopback port
 * `remotePort`, which leads to the gateway (as the gateway's reverse forward would).
 */
async function relayTo(gatewayPort: number) {
  const host = utils.generateKeyPairSync('ed25519');
  const hostKey = utils.parseKey(host.private) as ssh2.ParsedKey;
  const fingerprint = `SHA256:${createHash('sha256').update(hostKey.getPublicSSH()).digest('base64').replace(/=+$/, '')}`;
  const join = utils.generateKeyPairSync('ed25519');
  const allowed = (utils.parseKey(join.public) as ssh2.ParsedKey).getPublicSSH();
  const remotePort = 41234;
  const clients = new Set<Connection>();
  const opened: number[] = [];
  const server = new SshServer({ hostKeys: [host.private] }, (client) => {
    clients.add(client);
    client.on('close', () => clients.delete(client));
    client.on('error', () => {});
    client.on('authentication', (ctx) => {
      if (ctx.method === 'publickey' && ctx.username === 'relay' && ctx.key.data.equals(allowed))
        return ctx.accept();
      ctx.reject(['publickey']);
    });
    client.on('ready', () => {
      client.on('tcpip', (accept, reject, info) => {
        opened.push(info.destPort);
        if (info.destIP !== '127.0.0.1' || info.destPort !== remotePort) return reject();
        const socket = tcpConnect(gatewayPort, '127.0.0.1', () => {
          const channel = accept();
          channel.pipe(socket).pipe(channel);
        });
      });
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as AddressInfo).port;
  cleanups.push(
    () => new Promise((r) => server.close(r)),
    () => clients.forEach((c) => c.end()),
  );
  return {
    relay: { host: '127.0.0.1', port, user: 'relay', fingerprint, remotePort, key: join.private },
    opened,
    dropAll: () => clients.forEach((c) => c.end()),
  };
}

const until = async (done: () => boolean, what: string) => {
  const start = Date.now();
  while (!done()) {
    if (Date.now() - start > 10_000) throw new Error(`Timed out: ${what}`);
    await new Promise((r) => setTimeout(r, 20));
  }
};

describe('the SSH tunnel', () => {
  it('joins with the invite, then uses its key; the local address reaches the server', async () => {
    const pair = utils.generateKeyPairSync('ed25519');
    const g = await gateway(pair.public);
    const states: TunnelState['state'][] = [];
    const tunnel = new SshTunnel(
      { host: '127.0.0.1', port: g.port, fingerprint: g.fingerprint },
      { kind: 'invite', token: 'good-token' },
      (s) => states.push(s.state),
    );
    cleanups.push(() => tunnel.stop());
    const local = await tunnel.listen(0);
    expect(await tunnel.waitConnected()).toEqual({ state: 'connected' });
    expect(await (await fetch(`http://127.0.0.1:${local}/api/x`)).text()).toBe('hello /api/x');

    tunnel.reconnectWith({ kind: 'key', privateKey: pair.private });
    await until(() => tunnel.current.state === 'connected', 'reconnecting with the key');
    expect(await (await fetch(`http://127.0.0.1:${local}/again`)).text()).toBe('hello /again');

    // Dropped by the server: it comes back by itself, and requests meanwhile wait for it.
    g.dropAll();
    expect(await (await fetch(`http://127.0.0.1:${local}/after`)).text()).toBe('hello /after');
    expect(states).toContain('offline');
  });

  it('refuses a gateway whose host key isn’t the invite’s, and says why', async () => {
    const g = await gateway(utils.generateKeyPairSync('ed25519').public);
    const tunnel = new SshTunnel(
      { host: '127.0.0.1', port: g.port, fingerprint: `SHA256:${'x'.repeat(43)}` },
      { kind: 'invite', token: 'good-token' },
    );
    cleanups.push(() => tunnel.stop());
    await tunnel.listen(0);
    const state = await tunnel.waitConnected();
    expect(state.state).toBe('offline');
    expect(state.state === 'offline' && state.error).toContain(g.fingerprint);
  });

  it('a used invite: the server didn’t let it in', async () => {
    const g = await gateway(utils.generateKeyPairSync('ed25519').public);
    const tunnel = new SshTunnel(
      { host: '127.0.0.1', port: g.port, fingerprint: g.fingerprint },
      { kind: 'invite', token: 'used-token' },
    );
    cleanups.push(() => tunnel.stop());
    await tunnel.listen(0);
    const state = await tunnel.waitConnected();
    expect(state.state === 'offline' && state.error).toMatch(/didn’t let this computer in/);
  });

  it('goes through a relay: the VPS with the join key, then the gateway inside it', async () => {
    const pair = utils.generateKeyPairSync('ed25519');
    const g = await gateway(pair.public);
    const r = await relayTo(g.port);
    const tunnel = new SshTunnel(
      { host: '', port: 0, fingerprint: g.fingerprint, relay: r.relay },
      { kind: 'invite', token: 'good-token' },
    );
    cleanups.push(() => tunnel.stop());
    const local = await tunnel.listen(0);
    expect(await tunnel.waitConnected()).toEqual({ state: 'connected' });
    expect(await (await fetch(`http://127.0.0.1:${local}/hop`)).text()).toBe('hello /hop');
    expect(r.opened).toEqual([41234]);

    tunnel.reconnectWith({ kind: 'key', privateKey: pair.private });
    await until(() => tunnel.current.state === 'connected', 'reconnecting with the key');
    // The relay drops: it comes back by itself.
    r.dropAll();
    expect(await (await fetch(`http://127.0.0.1:${local}/after`)).text()).toBe('hello /after');
  });

  it('through a relay: a wrong relay key, or the server not connected to it, says so', async () => {
    const g = await gateway(utils.generateKeyPairSync('ed25519').public);
    const r = await relayTo(g.port);
    const wrongHost = new SshTunnel(
      {
        host: '',
        port: 0,
        fingerprint: g.fingerprint,
        relay: { ...r.relay, fingerprint: `SHA256:${'x'.repeat(43)}` },
      },
      { kind: 'invite', token: 'good-token' },
    );
    cleanups.push(() => wrongHost.stop());
    await wrongHost.listen(0);
    const a = await wrongHost.waitConnected();
    expect(a.state === 'offline' && a.error).toMatch(/relay’s SSH key isn’t the one/);

    const noServer = new SshTunnel(
      { host: '', port: 0, fingerprint: g.fingerprint, relay: { ...r.relay, remotePort: 41235 } },
      { kind: 'invite', token: 'good-token' },
    );
    cleanups.push(() => noServer.stop());
    await noServer.listen(0);
    const b = await noServer.waitConnected();
    expect(b.state === 'offline' && b.error).toMatch(/server isn’t connected to it/);
  });
});
