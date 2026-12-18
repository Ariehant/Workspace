/**
 * A stand-in machine over SSH for tests: an `ssh2` server that signs in one account (its
 * password, or a key in its `~/.ssh/authorized_keys`) and runs commands with `sh` in a folder of
 * its own (its home), with a stand-in `docker` (and `sudo`) first on the PATH. The `docker` keeps
 * whether the `workspace` stack is up and notes what it's asked.
 */
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import ssh2, { type ParsedKey } from 'ssh2';
import { newSshKeyPair } from '../ssh-keys';

// ssh2 is CommonJS: Node's ESM loader (Playwright's tests) sees only its default export.
const { Server, utils } = ssh2;

export interface SshHost {
  port: number;
  fingerprint: string;
  home: string;
  /** What `docker` was asked, one line each. */
  log(): string;
  up(): boolean;
  close(): Promise<void>;
}

export async function startSshHost(
  options: {
    username?: string;
    password?: string;
    /** Docker works only through `sudo` (the account isn't in the docker group). */
    dockerNeedsSudo?: boolean;
    /** No Workspace server there. */
    noServer?: boolean;
  } = {},
): Promise<SshHost> {
  const username = options.username ?? 'admin';
  const password = options.password ?? 'correct horse';
  const home = mkdtempSync(join(tmpdir(), 'workspace-ssh-host-'));
  const bin = join(home, 'bin');
  mkdirSync(bin);
  const log = join(home, 'docker.log');
  const up = join(home, 'docker.up');
  writeFileSync(log, '');
  writeFileSync(up, '');
  const host = newSshKeyPair();
  const hostKey = utils.parseKey(host.public);
  if (hostKey instanceof Error) throw hostKey;
  writeFileSync(
    join(bin, 'docker'),
    `#!/bin/sh
echo "$*" >> "${log}"
${options.dockerNeedsSudo ? `[ "$AS_ROOT" = 1 ] || { echo "permission denied while trying to connect to the Docker daemon socket" >&2; exit 1; }` : ''}
case "$*" in
  version*) echo 29.0 ;;
  "compose ls --all --format json") ${options.noServer ? `echo '[]'` : `echo '[{"Name":"workspace","Status":"running(3)"}]'`} ;;
  *" ps --all --format json")
    if [ -f "${up}" ]; then state=running; else state=exited; fi
    echo '{"Service":"server","State":"'$state'"}'
    echo '{"Service":"postgres","State":"'$state'"}' ;;
  *" ps --all -q") ${options.noServer ? 'true' : 'echo 0123456789ab'} ;;
  *" start"|*" restart") touch "${up}"; echo "Container workspace-server-1 Started" >&2 ;;
  *" stop") rm -f "${up}"; echo "Container workspace-server-1 Stopped" >&2 ;;
  *" logs "*) echo "server: listening" ;;
esac
`,
  );
  writeFileSync(
    join(bin, 'sudo'),
    `#!/bin/sh
[ "$1" = -n ] && shift
AS_ROOT=1 exec "$@"
`,
  );
  chmodSync(join(bin, 'docker'), 0o755);
  chmodSync(join(bin, 'sudo'), 0o755);

  const authorized = (): ParsedKey[] => {
    const file = join(home, '.ssh', 'authorized_keys');
    if (!existsSync(file)) return [];
    return readFileSync(file, 'utf8')
      .split('\n')
      .filter(Boolean)
      .flatMap((line) => {
        const key = utils.parseKey(line);
        return key instanceof Error ? [] : Array.isArray(key) ? key : [key];
      });
  };

  const server = new Server({ hostKeys: [host.private] }, (client) => {
    client
      .on('authentication', (ctx) => {
        if (ctx.username !== username) return ctx.reject();
        if (ctx.method === 'password' && ctx.password === password) return ctx.accept();
        if (ctx.method === 'publickey') {
          const key = authorized().find((k) => k.getPublicSSH().equals(ctx.key.data));
          if (key && (!ctx.signature || key.verify(ctx.blob!, ctx.signature, ctx.hashAlgo))) {
            return ctx.accept();
          }
        }
        ctx.reject(['password', 'publickey']);
      })
      .on('ready', () => {
        client.on('session', (accept) => {
          accept().on('exec', (acceptExec, _reject, info) => {
            const stream = acceptExec();
            const child = spawn('sh', ['-c', info.command], {
              cwd: home,
              env: { PATH: `${bin}:/usr/bin:/bin`, HOME: home },
            });
            child.stdout.on('data', (chunk: Buffer) => stream.write(chunk));
            child.stderr.on('data', (chunk: Buffer) => stream.stderr.write(chunk));
            child.on('close', (code) => {
              stream.exit(code ?? 1);
              stream.end();
            });
          });
        });
      })
      .on('error', () => {});
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    port: (server.address() as AddressInfo).port,
    // As `remote-server.ts` writes it (kept apart: that one imports the app's bundled scripts).
    fingerprint: createHash('sha256')
      .update(hostKey.getPublicSSH())
      .digest('base64')
      .replace(/=+$/, ''),
    home,
    log: () => readFileSync(log, 'utf8'),
    up: () => existsSync(up),
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}
