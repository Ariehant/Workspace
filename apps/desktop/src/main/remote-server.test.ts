import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { utils } from 'ssh2';
import { afterEach, describe, expect, it } from 'vitest';
import {
  checkRemote,
  controlRemote,
  hostFingerprint,
  setUpRemote,
  shellQuote,
} from './remote-server';
import { startSshHost, type SshHost } from './testing/ssh-host';

let host: SshHost | null = null;
afterEach(async () => {
  await host?.close();
  host = null;
});

const login = (h: SshHost) => ({ host: '127.0.0.1', port: h.port, username: 'admin' });

describe('a server’s machine over SSH', () => {
  it('quotes for the shell', () => {
    expect(shellQuote("it's")).toBe(`'it'\\''s'`);
  });

  it('reads the host key before anything is sent', async () => {
    host = await startSshHost();
    expect(await hostFingerprint(login(host))).toEqual({ ok: { fingerprint: host.fingerprint } });
  });

  it('sets up with the password once, then starts, stops and checks it with its own key', async () => {
    host = await startSshHost();
    const setup = await setUpRemote({
      ...login(host),
      fingerprint: host.fingerprint,
      auth: { kind: 'password', password: 'correct horse' },
    });
    if ('error' in setup) throw new Error(setup.error);
    const { access, privateKey } = setup.ok;
    expect(access).toMatchObject({ project: 'workspace', sudo: false, keyPath: null });
    expect(privateKey).toContain('OPENSSH PRIVATE KEY');

    // The key works without the password.
    expect(await controlRemote(access, privateKey, 'stop')).toEqual({ ok: true });
    expect(host.up()).toBe(false);
    expect(host.log()).toContain('compose -p workspace stop\n');
    let info = await checkRemote(access, privateKey, 'http://127.0.0.1:1', null);
    expect(info.state).toBe('stopped');
    expect(await controlRemote(access, privateKey, 'start')).toEqual({ ok: true });
    info = await checkRemote(access, privateKey, 'http://127.0.0.1:1', null, 1000);
    // Up, but its address doesn't answer: starting, until 3 minutes have gone by.
    expect(info).toMatchObject({ state: 'starting', upSince: 1000 });
    info = await checkRemote(access, privateKey, 'http://127.0.0.1:1', 1000, 1000 + 181_000);
    expect(info.state).toBe('unhealthy');
    expect(info.detail).toContain('server: listening');
  });

  it('refuses a host key other than the one checked', async () => {
    host = await startSshHost();
    const setup = await setUpRemote({
      ...login(host),
      fingerprint: 'AAAA',
      auth: { kind: 'password', password: 'correct horse' },
    });
    expect(setup).toEqual({ error: expect.stringContaining('host key changed') });
  });

  it('refuses a wrong password', async () => {
    host = await startSshHost();
    const setup = await setUpRemote({
      ...login(host),
      fingerprint: host.fingerprint,
      auth: { kind: 'password', password: 'nope' },
    });
    expect(setup).toEqual({ error: 'The user name, password or key was refused.' });
  });

  it('uses Docker through sudo when the account needs it', async () => {
    host = await startSshHost({ dockerNeedsSudo: true });
    const setup = await setUpRemote({
      ...login(host),
      fingerprint: host.fingerprint,
      auth: { kind: 'password', password: 'correct horse' },
    });
    if ('error' in setup) throw new Error(setup.error);
    expect(setup.ok.access.sudo).toBe(true);
    expect(await controlRemote(setup.ok.access, setup.ok.privateKey, 'restart')).toEqual({
      ok: true,
    });
  });

  it('says so when no Workspace server is there', async () => {
    host = await startSshHost({ noServer: true });
    const setup = await setUpRemote({
      ...login(host),
      fingerprint: host.fingerprint,
      auth: { kind: 'password', password: 'correct horse' },
    });
    expect(setup).toEqual({ error: expect.stringContaining('No Workspace server was found') });
  });

  it('signs in with a key file', async () => {
    host = await startSshHost();
    const pair = utils.generateKeyPairSync('ed25519');
    mkdirSync(join(host.home, '.ssh'), { recursive: true });
    writeFileSync(join(host.home, '.ssh', 'authorized_keys'), `${pair.public}\n`);
    const dir = mkdtempSync(join(tmpdir(), 'workspace-key-'));
    writeFileSync(join(dir, 'id_ed25519'), pair.private);
    const setup = await setUpRemote({
      ...login(host),
      fingerprint: host.fingerprint,
      auth: { kind: 'key', path: join(dir, 'id_ed25519') },
    });
    if ('error' in setup) throw new Error(setup.error);
    expect(setup.ok.privateKey).toBeNull();
    expect(setup.ok.access.keyPath).toBe(join(dir, 'id_ed25519'));
    expect((await checkRemote(setup.ok.access, null, 'http://127.0.0.1:1', null)).state).toBe(
      'starting',
    );
  });
});
