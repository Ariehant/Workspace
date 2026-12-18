/**
 * Setting up the VPS relay against a real OpenSSH sshd (skipped where sshd isn't installed):
 * the keys go into `authorized_keys` and are tried, `checkRelay` sees whether a server listens
 * at the other end, and setting it up again replaces the earlier relay's lines.
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client, utils } from 'ssh2';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { SSHD, startSshd, type TestSshd } from '../../../server/src/ssh/test-sshd';
import { checkRelay, openSshRecent, setUpRelay, type RelaySettings } from './relay-setup';

describe('openSshRecent', () => {
  it('needs OpenSSH 7.8 or later', () => {
    expect(openSshRecent('OpenSSH_9.6p1 Ubuntu-3ubuntu13')).toBe(true);
    expect(openSshRecent('OpenSSH_7.8')).toBe(true);
    expect(openSshRecent('OpenSSH_7.4')).toBe(false);
    expect(openSshRecent('dropbear_2022.83')).toBe(false);
  });
});

describe.skipIf(!SSHD)('setting up the relay on a VPS', () => {
  let sshd: TestSshd;
  let dir: string;
  let keyPath: string;
  const admin = utils.generateKeyPairSync('ed25519', { comment: 'admin' });
  const login = () => ({
    host: sshd.host,
    port: sshd.port,
    username: sshd.user,
    fingerprint: sshd.fingerprint.replace(/^SHA256:/, ''),
    auth: { kind: 'key' as const, path: keyPath },
  });

  beforeAll(async () => {
    sshd = (await startSshd())!;
    dir = mkdtempSync(join(tmpdir(), 'relay-setup-'));
    keyPath = join(dir, 'admin');
    writeFileSync(keyPath, admin.private, { mode: 0o600 });
    sshd.authorizeAdmin(admin.public);
  });
  afterAll(async () => {
    await sshd?.stop();
    rmSync(dir, { recursive: true, force: true });
  });

  /** The server's side: listen on the VPS with the relay key and answer like an SSH server. */
  async function listenAsServer(relay: RelaySettings): Promise<Client> {
    const client = new Client();
    await new Promise<void>((resolve, reject) => {
      client
        .on('ready', () => resolve())
        .on('error', reject)
        .connect({
          host: relay.host,
          port: relay.port,
          username: relay.user,
          privateKey: relay.key,
        });
    });
    client.on('tcp connection', (_info, accept) => accept().write('SSH-2.0-gateway\r\n'));
    await new Promise<void>((resolve, reject) =>
      client.forwardIn('127.0.0.1', relay.remotePort, (error) =>
        error ? reject(error) : resolve(),
      ),
    );
    return client;
  }

  let first: RelaySettings;

  /** The VPS account's `~/.ssh/authorized_keys` (with an earlier line of its own). */
  const accountKeys = () => join(sshd.home, '.ssh', 'authorized_keys');

  it('adds two restricted keys, tries them, and keeps the account’s own', async () => {
    writeFileSync(accountKeys(), 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOwn own@laptop\n');
    const result = await setUpRelay(login(), null);
    if ('error' in result) throw new Error(result.error);
    first = result.ok;
    expect(first.fingerprint).toBe(sshd.fingerprint);
    expect(first.remotePort).toBeGreaterThanOrEqual(20_000);
    const lines = readFileSync(accountKeys(), 'utf8').trim().split('\n');
    expect(lines).toHaveLength(3);
    expect(lines[0]).toBe('ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOwn own@laptop');
    expect(lines[1]).toMatch(
      new RegExp(
        `^restrict,port-forwarding,command="/bin/false",permitlisten="127.0.0.1:${first.remotePort}"`,
      ),
    );
    expect(lines[1]).toMatch(new RegExp(`workspace-relay-${first.id}$`));
    expect(lines[2]).toMatch(new RegExp(`permitopen="127.0.0.1:${first.remotePort}"`));
    expect(lines[2]).toMatch(new RegExp(`workspace-relay-${first.id}-join$`));
  });

  it('says whether the server answers at the other end', async () => {
    const offline = await checkRelay(first);
    expect(offline).toEqual({ state: 'offline', error: expect.stringMatching(/isn’t connected/) });
    const server = await listenAsServer(first);
    try {
      expect(await checkRelay(first)).toEqual({ state: 'connected' });
    } finally {
      server.end();
    }
  });

  it('replaces the earlier relay’s lines when set up again', async () => {
    const result = await setUpRelay(login(), first.id);
    if ('error' in result) throw new Error(result.error);
    expect(result.ok.id).not.toBe(first.id);
    const text = readFileSync(accountKeys(), 'utf8');
    expect(text).not.toContain(first.id);
    expect(text).toContain(`workspace-relay-${result.ok.id}-join`);
    expect(text.trim().split('\n')).toHaveLength(3);
    expect(text.startsWith('ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOwn own@laptop\n')).toBe(true);
  });

  it('refuses a VPS whose host key isn’t the one checked', async () => {
    const result = await setUpRelay(
      { ...login(), fingerprint: 'AAAA' + login().fingerprint.slice(4) },
      null,
    );
    expect('error' in result && result.error).toMatch(/host key|isn’t the one/i);
  });

  it('refuses a login the VPS doesn’t take', async () => {
    const other = join(dir, 'other');
    writeFileSync(other, utils.generateKeyPairSync('ed25519').private, { mode: 0o600 });
    const result = await setUpRelay({ ...login(), auth: { kind: 'key', path: other } }, null);
    expect('error' in result && result.error).toMatch(/refused/);
  });
});
