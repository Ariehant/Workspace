/**
 * A real OpenSSH `sshd` for tests (the VPS relay): on a free port of 127.0.0.1, as this user,
 * with its own host key and `authorized_keys`. Null when sshd isn't installed (the tests skip).
 * The desktop's relay tests use it too, so it imports nothing from the server.
 */
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, connect } from 'node:net';
import { tmpdir, userInfo } from 'node:os';
import { join } from 'node:path';
import ssh2 from 'ssh2';
import { newSshKeyPair } from './keys';

const { utils } = ssh2;

export const SSHD = ['/usr/sbin/sshd', '/usr/local/sbin/sshd'].find((path) => existsSync(path));

export interface TestSshd {
  host: string;
  port: number;
  user: string;
  fingerprint: string;
  /** Its `authorized_keys` file (not the user's own). */
  authorizedKeys: string;
  /**
   * The home a key let in by `authorizeAdmin` gets (its `~`): `~/.ssh/authorized_keys` there is
   * read too, so the relay's setup, which adds its keys there, never touches the real home.
   */
  home: string;
  /** Replace `authorized_keys` (sshd reads it at each sign-in). */
  authorize(lines: string[]): void;
  /** Let a key in with its own home (`home`), as a VPS account's login. */
  authorizeAdmin(publicKey: string): void;
  /** What sshd logged. */
  log(): string;
  stop(): Promise<void>;
}

const freePort = () =>
  new Promise<number>((resolve) => {
    const probe = createServer().listen(0, '127.0.0.1', () => {
      const { port } = probe.address() as { port: number };
      probe.close(() => resolve(port));
    });
  });

export async function startSshd(): Promise<TestSshd | null> {
  if (!SSHD) return null;
  const dir = mkdtempSync(join(tmpdir(), 'sshd-'));
  const pair = newSshKeyPair();
  const hostKey = join(dir, 'host_ed25519');
  writeFileSync(hostKey, pair.private, { mode: 0o600 });
  const parsed = utils.parseKey(pair.public);
  const publicKey = (
    Array.isArray(parsed) ? parsed[0]! : (parsed as ssh2.ParsedKey)
  ).getPublicSSH();
  // As `ssh-keygen -l` prints it (the desktop and the gateway both use this form).
  const fingerprint = `SHA256:${createHash('sha256').update(publicKey).digest('base64').replace(/=+$/, '')}`;
  const authorized = join(dir, 'authorized_keys');
  writeFileSync(authorized, '', { mode: 0o600 });
  const home = join(dir, 'home');
  mkdirSync(join(home, '.ssh'), { recursive: true, mode: 0o700 });
  const port = await freePort();
  const config = join(dir, 'sshd_config');
  writeFileSync(
    config,
    [
      `Port ${port}`,
      'ListenAddress 127.0.0.1',
      `HostKey ${hostKey}`,
      `PidFile ${join(dir, 'sshd.pid')}`,
      `AuthorizedKeysFile ${authorized} ${join(home, '.ssh', 'authorized_keys')}`,
      // For `environment="HOME=…"` on the admin's key.
      'PermitUserEnvironment yes',
      'PasswordAuthentication no',
      'KbdInteractiveAuthentication no',
      'UsePAM no',
      'StrictModes no',
      'PermitRootLogin prohibit-password',
      'AllowTcpForwarding yes',
      'LogLevel VERBOSE',
    ].join('\n') + '\n',
  );
  // Root's sshd separates privileges into /run/sshd.
  if (process.getuid?.() === 0) mkdirSync('/run/sshd', { recursive: true, mode: 0o755 });
  const check = spawnSync(SSHD, ['-t', '-f', config], { encoding: 'utf8' });
  if (check.status !== 0) throw new Error(`sshd -t: ${check.stderr}`);
  let log = '';
  const child: ChildProcess = spawn(SSHD, ['-D', '-e', '-f', config], {
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  child.stderr!.on('data', (chunk: Buffer) => (log += chunk.toString()));
  // Up once it accepts connections.
  for (let i = 0; i < 100; i++) {
    const open = await new Promise<boolean>((resolve) => {
      const socket = connect(port, '127.0.0.1');
      socket.once('connect', () => {
        socket.destroy();
        resolve(true);
      });
      socket.once('error', () => resolve(false));
    });
    if (open) break;
    if (child.exitCode !== null) throw new Error(`sshd exited: ${log}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return {
    host: '127.0.0.1',
    port,
    user: userInfo().username,
    fingerprint,
    authorizedKeys: authorized,
    home,
    authorize: (lines) => writeFileSync(authorized, lines.join('\n') + '\n', { mode: 0o600 }),
    authorizeAdmin: (publicKey) =>
      writeFileSync(authorized, `environment="HOME=${home}" ${publicKey.trim()}\n`, {
        mode: 0o600,
      }),
    log: () => log,
    stop: async () => {
      if (child.exitCode === null) {
        const exited = new Promise((resolve) => child.once('exit', resolve));
        child.kill();
        await exited;
      }
      rmSync(dir, { recursive: true, force: true });
    },
  };
}
