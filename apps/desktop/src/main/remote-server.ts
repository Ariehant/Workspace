/**
 * A saved server's machine over SSH (a VPS set up with `infra/install.sh --domain`, or another
 * computer's "Set up a server on this computer"): its status, Start, Stop and Restart, with the
 * same `docker compose` commands as on this computer, run there.
 *
 * - **The host key is pinned.** The person checks its fingerprint before anything is sent
 *   (`hostFingerprint`), and every later connection must show the same key.
 * - **Access:** with the account's password once, the app makes its own ed25519 key and adds it
 *   to that account's `~/.ssh/authorized_keys`; the password isn't kept. Or a key file on this
 *   computer.
 * - **Docker:** the account must be able to use it (the `docker` group), or run `sudo` without a
 *   password. Only Compose's project-name commands are used (`-p workspace ps|start|stop|restart
 *   |logs`), so the server's settings (`.env`, readable by root only) are never read.
 */
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { Client, utils, type ConnectConfig } from 'ssh2';
import type { LocalServerAction, RemoteLogin, RemoteServerInfo, RemoteSetup } from '../shared/ipc';
import { parsePs, serverState } from './server-setup';
import { newSshKeyPair } from './ssh-keys';

type Result<T = true> = { ok: T } | { error: string };

/** What's kept to reach the machine again (the key itself is sealed by the caller). */
export interface RemoteAccess extends RemoteLogin {
  /** SHA256 of the host key, base64 without padding (as `ssh` prints after `SHA256:`). */
  fingerprint: string;
  /** The Compose project: `workspace` (install.sh --domain) or `workspace-local`. */
  project: string;
  /** Docker is used through `sudo -n` there. */
  sudo: boolean;
  /** A key file on this computer (else the app's own key). */
  keyPath: string | null;
}

/** The projects Workspace's setups make, most likely first. */
const PROJECTS = ['workspace', 'workspace-local'];
const TIMEOUT_MS = 15_000;
const COMMAND_TIMEOUT_MS = 120_000;

export const fingerprintOf = (key: Buffer) =>
  createHash('sha256').update(key).digest('base64').replace(/=+$/, '');

/** `'…'` for a POSIX shell. */
export const shellQuote = (value: string) => `'${value.replace(/'/g, `'\\''`)}'`;

const expandHome = (path: string) => (path.startsWith('~/') ? homedir() + path.slice(1) : path);

const reason = (error: unknown) => {
  const text = error instanceof Error ? error.message : String(error);
  if (/authentication methods failed/i.test(text))
    return 'The user name, password or key was refused.';
  if (/ECONNREFUSED/.test(text)) return 'Nothing answers on that port (is SSH running there?).';
  if (/ENOTFOUND|EAI_AGAIN/.test(text)) return 'That host name isn’t known.';
  if (/Timed out/i.test(text)) return 'It didn’t answer in time.';
  return text;
};

/** The host's key fingerprint, to show the person before anything else is sent. */
export function hostFingerprint(
  login: Pick<RemoteLogin, 'host' | 'port'>,
): Promise<Result<{ fingerprint: string }>> {
  return new Promise((resolve) => {
    const client = new Client();
    let fingerprint: string | null = null;
    const done = (result: Result<{ fingerprint: string }>) => {
      client.end();
      resolve(result);
    };
    client
      .on('ready', () => done(fingerprint ? { ok: { fingerprint } } : { error: 'No host key.' }))
      .on('error', (error) =>
        // Refused on purpose once the key is read (nothing is sent).
        done(fingerprint ? { ok: { fingerprint } } : { error: reason(error) }),
      )
      .connect({
        host: login.host,
        port: login.port,
        username: 'workspace-host-key-check',
        readyTimeout: TIMEOUT_MS,
        hostVerifier: (key: Buffer) => {
          fingerprint = fingerprintOf(key);
          return false;
        },
      });
  });
}

/** An open connection that checks the host key. */
export async function open(
  login: RemoteLogin & { fingerprint: string },
  auth: { password: string } | { privateKey: string | Buffer },
): Promise<Client> {
  return new Promise((resolve, reject) => {
    const client = new Client();
    let wrongKey: string | null = null;
    const config: ConnectConfig = {
      host: login.host,
      port: login.port,
      username: login.username,
      readyTimeout: TIMEOUT_MS,
      keepaliveInterval: 15_000,
      hostVerifier: (key: Buffer) => {
        const seen = fingerprintOf(key);
        if (seen === login.fingerprint) return true;
        wrongKey = seen;
        return false;
      },
      ...auth,
    };
    client
      .once('ready', () => resolve(client))
      .once('error', (error) => {
        client.end();
        reject(
          new Error(
            wrongKey
              ? `The machine’s host key changed (now SHA256:${wrongKey}). If you didn’t reinstall it, someone may be in between: set up SSH access again only once you’re sure.`
              : reason(error),
          ),
        );
      })
      .connect(config);
  });
}

/** Sign in with the password or key file, the host key checked (the caller ends it). */
export async function signIn(setup: RemoteSetup): Promise<Result<Client>> {
  try {
    if (setup.auth.kind === 'password') {
      return { ok: await open(setup, { password: setup.auth.password }) };
    }
    const keyPath = setup.auth.path.trim();
    let key: Buffer;
    try {
      key = await readFile(expandHome(keyPath));
    } catch {
      return { error: `Can’t read the key file ${keyPath}.` };
    }
    const parsed = utils.parseKey(key);
    if (parsed instanceof Error) {
      return {
        error: /passphrase/i.test(parsed.message)
          ? 'That key has a passphrase. Use the password instead: the app makes a key of its own.'
          : `That isn’t a private key the app can use (${parsed.message}).`,
      };
    }
    return { ok: await open(setup, { privateKey: key }) };
  } catch (error) {
    return { error: reason(error) };
  }
}

/** Run a command there: its exit code and output (stdout, then stderr). */
export function exec(
  client: Client,
  command: string,
  timeoutMs = COMMAND_TIMEOUT_MS,
): Promise<{ code: number; output: string }> {
  return new Promise((resolve, reject) => {
    client.exec(command, (error, stream) => {
      if (error) return reject(error);
      let out = '';
      let err = '';
      let exit: number | null = null;
      const timer = setTimeout(() => {
        stream.close();
        resolve({ code: 124, output: `${out}${err}\nTimed out.` });
      }, timeoutMs);
      stream
        .on('data', (chunk: Buffer) => (out += chunk.toString()))
        .on('exit', (code: number | null) => (exit = code))
        .on('close', () => {
          clearTimeout(timer);
          resolve({ code: exit ?? 1, output: out + err });
        });
      stream.stderr.on('data', (chunk: Buffer) => (err += chunk.toString()));
    });
  });
}

const lastLines = (output: string, lines = 5) => output.trim().split('\n').slice(-lines).join('\n');

/** `docker …` there, through `sudo -n` when that's how it can be used. */
const docker = (access: Pick<RemoteAccess, 'sudo'>, args: string) =>
  `${access.sudo ? 'sudo -n ' : ''}docker ${args}`;

const compose = (access: Pick<RemoteAccess, 'sudo' | 'project'>, args: string) =>
  docker(access, `compose -p ${shellQuote(access.project)} ${args}`);

/**
 * Set up access: check the host key the person saw, sign in, add the app's key (password
 * setups: its private half is returned, for the caller to seal), and find Docker and the
 * Workspace server there.
 */
export async function setUpRemote(
  setup: RemoteSetup,
  comment = 'workspace-desktop',
): Promise<Result<{ access: RemoteAccess; privateKey: string | null }>> {
  const signedIn = await signIn(setup);
  if ('error' in signedIn) return signedIn;
  const client = signedIn.ok;
  let privateKey: string | null = null;
  const keyPath = setup.auth.kind === 'key' ? setup.auth.path.trim() : null;
  try {
    if (setup.auth.kind === 'password') {
      const pair = newSshKeyPair(comment);
      const line = pair.public.trim();
      const added = await exec(
        client,
        `umask 077 && mkdir -p ~/.ssh && touch ~/.ssh/authorized_keys && ` +
          `(grep -qxF ${shellQuote(line)} ~/.ssh/authorized_keys || printf '%s\\n' ${shellQuote(line)} >> ~/.ssh/authorized_keys)`,
      );
      if (added.code !== 0) {
        return { error: `Couldn’t add this app’s key there:\n${lastLines(added.output)}` };
      }
      privateKey = pair.private;
    }
    let sudo = false;
    const version = await exec(client, docker({ sudo }, "version --format '{{.Server.Version}}'"));
    if (version.code !== 0) {
      sudo = true;
      const viaSudo = await exec(
        client,
        docker({ sudo }, "version --format '{{.Server.Version}}'"),
      );
      if (viaSudo.code !== 0) {
        return {
          error:
            /command not found|not found/i.test(version.output) && /not found/i.test(viaSudo.output)
              ? `Docker isn’t installed on ${setup.host}.`
              : `${setup.username} can’t use Docker on ${setup.host}. Add it to the docker group (sudo usermod -aG docker ${setup.username}), or let it run sudo without a password, then try again.`,
        };
      }
    }
    const listed = await exec(client, docker({ sudo }, 'compose ls --all --format json'));
    const names = new Set<string>();
    try {
      for (const project of JSON.parse(listed.output.trim() || '[]') as { Name?: string }[]) {
        if (project.Name) names.add(project.Name);
      }
    } catch {
      // An older Compose: try the names directly.
    }
    let project: string | null = PROJECTS.find((name) => names.has(name)) ?? null;
    if (!project) {
      for (const name of PROJECTS) {
        const ps = await exec(client, compose({ sudo, project: name }, 'ps --all -q'));
        if (ps.code === 0 && ps.output.trim()) {
          project = name;
          break;
        }
      }
    }
    if (!project) {
      return {
        error: `No Workspace server was found on ${setup.host}. Set one up there first (infra/install.sh --domain …), then try again.`,
      };
    }
    return {
      ok: {
        access: {
          host: setup.host,
          port: setup.port,
          username: setup.username,
          fingerprint: setup.fingerprint,
          project,
          sudo,
          keyPath,
        },
        privateKey,
      },
    };
  } catch (error) {
    return { error: reason(error) };
  } finally {
    client.end();
  }
}

/** Connect with the access set up before (the app's key, or the key file). */
async function connect(access: RemoteAccess, privateKey: string | null): Promise<Client> {
  const key = access.keyPath ? await readFile(expandHome(access.keyPath)) : privateKey;
  if (!key) {
    throw new Error('This computer no longer has the key for it: set up SSH access again.');
  }
  return open(access, { privateKey: key });
}

/**
 * Its status: the containers there (`compose ps`) and whether its address answers from here.
 * `upSince`: when it was first seen up and not answering (tracked by the caller).
 */
export async function checkRemote(
  access: RemoteAccess,
  privateKey: string | null,
  url: string,
  upSince: number | null,
  now = Date.now(),
): Promise<RemoteServerInfo & { upSince: number | null }> {
  let client: Client;
  try {
    client = await connect(access, privateKey);
  } catch (error) {
    return { state: 'unreachable', detail: reason(error), upSince: null };
  }
  try {
    const ps = await exec(client, compose(access, 'ps --all --format json'));
    if (ps.code !== 0) return { state: 'unreachable', detail: lastLines(ps.output), upSince: null };
    const container = parsePs(ps.output).get('server');
    // Asked only while its container runs: Docker's word is what Start / Stop act on.
    const answers =
      container === 'running' &&
      (await fetch(`${url}/api/ready`, { signal: AbortSignal.timeout(5000) })
        .then((response) => response.ok)
        .catch(() => false));
    const up = container === 'running' && !answers;
    const since = up ? (upSince ?? now) : null;
    const state = serverState(answers, container, since, now);
    let detail: string | null = null;
    if (state === 'unhealthy') {
      const logs = await exec(client, compose(access, 'logs --tail 20 server'));
      detail = lastLines(logs.output);
    }
    return { state, detail, upSince: since };
  } catch (error) {
    return { state: 'unreachable', detail: reason(error), upSince: null };
  } finally {
    client.end();
  }
}

/** Start, stop or restart it there. */
export async function controlRemote(
  access: RemoteAccess,
  privateKey: string | null,
  action: LocalServerAction,
): Promise<Result> {
  let client: Client;
  try {
    client = await connect(access, privateKey);
  } catch (error) {
    return { error: reason(error) };
  }
  try {
    const done = await exec(client, compose(access, action));
    if (done.code !== 0) {
      return { error: `Docker couldn’t ${action} it:\n${lastLines(done.output)}` };
    }
    return { ok: true };
  } catch (error) {
    return { error: reason(error) };
  } finally {
    client.end();
  }
}

/** Take the app's own key out of that account's `authorized_keys` (best effort). */
export async function removeKey(access: RemoteAccess, privateKey: string): Promise<Result> {
  const parsed = utils.parseKey(privateKey);
  if (parsed instanceof Error || Array.isArray(parsed)) return { error: 'Not a key.' };
  const blob = parsed.getPublicSSH().toString('base64');
  let client: Client;
  try {
    client = await open(access, { privateKey });
  } catch (error) {
    return { error: reason(error) };
  }
  try {
    const file = '~/.ssh/authorized_keys';
    const done = await exec(
      client,
      `umask 077 && grep -vF ${shellQuote(blob)} ${file} > ${file}.workspace-new; mv ${file}.workspace-new ${file}`,
    );
    return done.code === 0 ? { ok: true } : { error: lastLines(done.output) };
  } catch (error) {
    return { error: reason(error) };
  } finally {
    client.end();
  }
}
