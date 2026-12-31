/**
 * Settings → Sync → "Set up a server on this computer": with Docker usable, the app writes the
 * server's settings (new secrets, a free port), downloads the newest image there is, starts the
 * stack, waits until it answers, then asks for the admin account and the workspace to upload.
 * Then the server card: its status, Stop / Start / Restart, and starting with the computer.
 * Against a stand-in `docker` (WORKSPACE_DOCKER) that notes what it's asked and keeps whether
 * the stack is up, and a stand-in server on the port the settings name.
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import type { Page } from '@playwright/test';
import { keyFromBody } from '@workspace/core';
import ssh2 from 'ssh2';
import { SSHD, startSshd } from '../../server/src/ssh/test-sshd';
import { expect, test } from './helpers';
import { newSshKeyPair } from '../src/main/ssh-keys';

/** Screenshots for the docs, when WORKSPACE_SHOTS names a folder. */
async function shot(window: Page, name: string) {
  const dir = process.env.WORKSPACE_SHOTS;
  if (!dir) return;
  mkdirSync(dir, { recursive: true });
  await window.waitForTimeout(250);
  await window.screenshot({ path: join(dir, `${name}.png`) });
}

const REPO = 'ghcr.io/ariehant/workspace-server';

/**
 * A `docker` that has only the `main` image, notes each command in `log`, and keeps whether the
 * stack is up in `up` (compose up / restart start it, stop stops it; ps reports it, and lists
 * the containers whether they run or not, as Docker does).
 */
function fakeDocker(dir: string) {
  // For the docs' screenshot of a setup under way, starting takes a moment.
  const shotsSlow = process.env.WORKSPACE_SHOTS
    ? 'echo "Container workspace-local-postgres-1 Creating"; sleep 3; '
    : '';
  const log = join(dir, 'docker.log');
  const up = join(dir, 'docker.up');
  const script = join(dir, 'docker');
  writeFileSync(
    script,
    `#!/bin/sh
echo "$*" >> "${log}"
case "$1" in
  version) echo 29.0 ;;
  pull)
    case "$2" in
      *:main) echo "main: Pulling from ariehant/workspace-server"; echo "Status: Downloaded newer image" ;;
      *) echo "Error response from daemon: manifest unknown" >&2; exit 1 ;;
    esac ;;
  image) exit 1 ;;
  update) echo "$3" ;;
  compose)
    case "$*" in
      *" up -d"*|*" restart"*)
        ${shotsSlow}touch "${up}"; echo "Container workspace-local-server-1 Started" ;;
      *" stop"*) rm -f "${up}"; echo "Container workspace-local-server-1 Stopped" ;;
      *" ps --all -q"*) echo 0123456789ab ;;
      *" ps "*)
        if [ -f "${up}" ]; then state=running; else state=exited; fi
        echo '{"Service":"server","State":"'$state'"}'
        echo '{"Service":"postgres","State":"'$state'"}' ;;
    esac ;;
esac
`,
    { mode: 0o755 },
  );
  writeFileSync(log, '');
  return {
    script,
    log: () => readFileSync(log, 'utf8'),
    up: () => existsSync(up),
    clear: () => writeFileSync(log, ''),
  };
}

/** A new server: not ready until the stack is "started", then it takes the first account. */
async function standIn(started: () => boolean) {
  const signups: unknown[] = [];
  const server = createServer((req, res) => {
    const json = (status: number, body: unknown) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    if (req.url === '/api/ready') return json(started() ? 200 : 503, { ok: started() });
    if (req.url === '/api/auth/config') {
      return json(200, { signup: 'invite', needsSetup: signups.length === 0, providers: [] });
    }
    if (req.url === '/api/auth/signup' && req.method === 'POST') {
      let body = '';
      req.on('data', (chunk: Buffer) => (body += chunk.toString()));
      req.on('end', () => {
        signups.push(JSON.parse(body));
        json(200, { user: { id: 'u1', email: 'ada@lab.io', name: 'Ada' }, token: 't1' });
      });
      return;
    }
    if (req.url === '/api/workspaces') return json(200, { workspaces: [] });
    json(401, { error: 'unauthorized', message: 'Sign in.' });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    port: (server.address() as AddressInfo).port,
    signups,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

test('sets up a server on this computer, then makes the admin account', async ({
  dataDir,
  launch,
}) => {
  mkdirSync(dataDir, { recursive: true });
  const docker = fakeDocker(dataDir);
  const server = await standIn(() => docker.up());
  // A port someone chose before (the stand-in's): kept, like the rest of what's there.
  mkdirSync(join(dataDir, 'server'), { recursive: true });
  appendFileSync(join(dataDir, 'server', '.env'), `PORT=${server.port}\nSMTP_FROM=a@b.c\n`);
  process.env.WORKSPACE_DOCKER = docker.script;
  try {
    const { window } = await launch();
    await window.getByTestId('sync-indicator').click();
    const dialog = window.getByTestId('sync-dialog');
    const local = dialog.getByTestId('local-server');
    await expect(local).toHaveAttribute('data-docker', 'ready');
    await local.getByTestId('local-server-setup').click();
    if (process.env.WORKSPACE_SHOTS) {
      await expect(dialog).toContainText('Container workspace-local-postgres-1 Creating');
      await local.screenshot({ path: join(process.env.WORKSPACE_SHOTS, 'local-server-setup.png') });
    }

    // Ready: the admin account is next.
    const url = `http://localhost:${server.port}`;
    await expect(dialog).toContainText(
      `Create an account on ${url} (a new server: this account becomes its admin)`,
    );
    await expect(dialog.getByTestId('sync-server')).toHaveCount(0);

    // The images it tried, newest first, then the stack started from its settings.
    const commands = docker.log().trim().split('\n');
    const pulls = commands.filter((c) => c.startsWith('pull '));
    expect(pulls.at(-1)).toBe(`pull ${REPO}:main`);
    expect(pulls).toContain(`pull ${REPO}:latest`);
    const dir = join(dataDir, 'server');
    const compose = `compose --project-directory ${dir} -f ${join(dir, 'docker-compose.yml')} --env-file ${join(dir, '.env')}`;
    expect(commands).toContain(`${compose} up -d --remove-orphans`);
    expect(commands.indexOf(`${compose} up -d --remove-orphans`)).toBeGreaterThan(
      commands.lastIndexOf(`pull ${REPO}:main`),
    );
    const env = readFileSync(join(dir, '.env'), 'utf8');
    expect(env).toContain(`PORT=${server.port}\n`);
    expect(env).toContain('SMTP_FROM=a@b.c\n');
    expect(env).toContain(`SERVER_IMAGE=${REPO}:main\n`);
    expect(env).toMatch(/^POSTGRES_PASSWORD=[A-Za-z0-9]{40}$/m);
    expect(env).toMatch(/^SECRETS_KEY=[A-Za-z0-9]{40}$/m);
    // Started with the computer (the default).
    expect(env).toContain('RESTART_POLICY=unless-stopped\n');
    expect(readFileSync(join(dir, 'docker-compose.yml'), 'utf8')).toBe(
      readFileSync(new URL('../../../infra/docker-compose.local.yml', import.meta.url), 'utf8'),
    );

    // The admin account, then this workspace goes up.
    await dialog.getByTestId('sync-name').fill('Ada');
    await dialog.getByTestId('sync-email').fill('ada@lab.io');
    await dialog.getByTestId('sync-password').fill('correct horse battery');
    await dialog.getByTestId('sync-sign-in').click();
    await expect(dialog.getByTestId('sync-upload')).toBeVisible();
    expect(server.signups).toMatchObject([{ email: 'ada@lab.io', name: 'Ada' }]);
  } finally {
    delete process.env.WORKSPACE_DOCKER;
    await server.close();
  }
});

test('the server card: its status, stop, start, restart, and starting with the computer', async ({
  dataDir,
  launch,
}) => {
  mkdirSync(dataDir, { recursive: true });
  const docker = fakeDocker(dataDir);
  const server = await standIn(() => docker.up());
  // Set up before, and running.
  const dir = join(dataDir, 'server');
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, '.env'),
    `PORT=${server.port}\nPOSTGRES_PASSWORD=p\nSECRETS_KEY=k\nSERVER_IMAGE=${REPO}:main\n`,
  );
  writeFileSync(join(dataDir, 'docker.up'), '');
  process.env.WORKSPACE_DOCKER = docker.script;
  try {
    const { window } = await launch();
    await window.getByTestId('sync-indicator').click();
    const card = window.getByTestId('sync-dialog').getByTestId('server-card');
    await expect(card.getByTestId('server-state')).toHaveText('Running');
    await expect(card).toContainText(`http://localhost:${server.port}`);
    await shot(window, 'server-1-running');

    // Stop: the stack stops, and it says so.
    docker.clear();
    await card.getByTestId('server-stop').click();
    await expect(card.getByTestId('server-state')).toHaveText('Stopped');
    expect(docker.log()).toMatch(/ stop\n/);
    expect(docker.up()).toBe(false);
    await expect(card.getByTestId('server-restart')).toBeDisabled();

    // Start again.
    await card.getByTestId('server-start').click();
    await expect(card.getByTestId('server-state')).toHaveText('Running');
    expect(docker.log()).toMatch(/ up -d --remove-orphans\n/);

    // Restart.
    docker.clear();
    await card.getByTestId('server-restart').click();
    await expect(card.getByTestId('server-state')).toHaveText('Running');
    expect(docker.log()).toMatch(/ restart\n/);

    // Not with the computer: Docker's restart policy changes at once, and in .env.
    docker.clear();
    await card.getByTestId('server-auto-computer').uncheck();
    await expect
      .poll(() => readFileSync(join(dir, '.env'), 'utf8'))
      .toContain('RESTART_POLICY=no\n');
    await expect.poll(() => docker.log()).toContain('update --restart=no 0123456789ab');
    // A schedule: its days and hours show.
    await card.getByTestId('server-auto-schedule').check();
    await expect(card.getByTestId('server-schedule')).toBeVisible();
    await expect(card.getByTestId('server-schedule-from')).toHaveValue('09:00');
    // With the computer again.
    await card.getByTestId('server-auto-computer').check();
    await expect
      .poll(() => readFileSync(join(dir, '.env'), 'utf8'))
      .toContain('RESTART_POLICY=unless-stopped\n');
    await shot(window, 'server-2-automatic');
    await card.getByTestId('server-auto-schedule').uncheck();
    await expect(card.getByTestId('server-schedule')).toBeHidden();
  } finally {
    delete process.env.WORKSPACE_DOCKER;
    await server.close();
  }
});

test('teammates over SSH: the gateway on a port, the address teammates use, and off again', async ({
  dataDir,
  launch,
}) => {
  mkdirSync(dataDir, { recursive: true });
  const docker = fakeDocker(dataDir);
  const server = await standIn(() => docker.up());
  const dir = join(dataDir, 'server');
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, '.env'),
    `PORT=${server.port}\nPOSTGRES_PASSWORD=p\nSECRETS_KEY=k\nSERVER_IMAGE=${REPO}:main\n`,
  );
  writeFileSync(join(dataDir, 'docker.up'), '');
  process.env.WORKSPACE_DOCKER = docker.script;
  const sshFile = join(dir, 'docker-compose.ssh.yml');
  const compose = `compose --project-directory ${dir} -f ${join(dir, 'docker-compose.yml')}`;
  try {
    const { window } = await launch();
    await window.getByTestId('sync-indicator').click();
    const card = window.getByTestId('sync-dialog').getByTestId('server-card');
    await expect(card.getByTestId('server-state')).toHaveText('Running');
    const ssh = card.getByTestId('server-ssh');
    await expect(ssh).toHaveAttribute('data-enabled', 'false');

    // On, with the address teammates use: the server is recreated with the gateway.
    docker.clear();
    await ssh.getByTestId('server-ssh-on').check();
    await expect(ssh.getByTestId('server-ssh-listen')).toHaveValue('2222');
    await ssh.getByTestId('server-ssh-host').fill('203.0.113.7');
    await ssh.getByTestId('server-ssh-public-port').fill('22022');
    await ssh.getByTestId('server-ssh-save').click();
    await expect(ssh).toHaveAttribute('data-enabled', 'true');
    await expect(ssh.getByTestId('server-ssh-save')).toBeHidden();
    const env = readFileSync(join(dir, '.env'), 'utf8');
    expect(env).toContain('SSH_LISTEN_PORT=2222\n');
    expect(env).toContain('SSH_PUBLIC_HOST=203.0.113.7\n');
    expect(env).toContain('SSH_PUBLIC_PORT=22022\n');
    expect(readFileSync(sshFile, 'utf8')).toBe(
      readFileSync(new URL('../../../infra/docker-compose.ssh.yml', import.meta.url), 'utf8'),
    );
    expect(docker.log()).toContain(
      `${compose} -f ${sshFile} --env-file ${join(dir, '.env')} up -d --remove-orphans`,
    );
    // How to forward the port by hand.
    await ssh.getByTestId('server-ssh-manual').locator('summary').click();
    await expect(ssh.getByTestId('server-ssh-manual')).toContainText(
      'Forward TCP port 22022 to this computer, port 2222.',
    );
    await shot(window, 'server-3-teammates-ssh');

    // Later commands keep the gateway (a restart, here).
    docker.clear();
    await card.getByTestId('server-restart').click();
    await expect(card.getByTestId('server-state')).toHaveText('Running');
    expect(docker.log()).toContain(`-f ${sshFile} --env-file`);

    // The server's own port can't be the gateway's.
    await ssh.getByTestId('server-ssh-listen').fill(String(server.port));
    await ssh.getByTestId('server-ssh-save').click();
    await expect(ssh).toContainText('That port is the server’s own');
    await ssh.getByTestId('server-ssh-listen').fill('2222');

    // Off: the file goes, and the server is recreated without it.
    docker.clear();
    await ssh.getByTestId('server-ssh-on').uncheck();
    await ssh.getByTestId('server-ssh-save').click();
    await expect(ssh).toHaveAttribute('data-enabled', 'false');
    expect(existsSync(sshFile)).toBe(false);
    expect(docker.log()).toContain(
      `${compose} --env-file ${join(dir, '.env')} up -d --remove-orphans`,
    );
  } finally {
    delete process.env.WORKSPACE_DOCKER;
    await server.close();
  }
});

test('teammates through a VPS relay: set up with the VPS login, checked, and stopped', async ({
  dataDir,
  launch,
}) => {
  test.skip(!SSHD, 'needs OpenSSH’s sshd');
  test.setTimeout(120_000);
  mkdirSync(dataDir, { recursive: true });
  const docker = fakeDocker(dataDir);
  const server = await standIn(() => docker.up());
  const dir = join(dataDir, 'server');
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, '.env'),
    `PORT=${server.port}\nPOSTGRES_PASSWORD=p\nSECRETS_KEY=k\nSERVER_IMAGE=${REPO}:main\n`,
  );
  writeFileSync(join(dataDir, 'docker.up'), '');
  process.env.WORKSPACE_DOCKER = docker.script;
  // The VPS: a real sshd, and the account's login as a key file.
  const vps = (await startSshd())!;
  const admin = newSshKeyPair();
  const keyFile = join(dataDir, 'vps-key');
  writeFileSync(keyFile, admin.private, { mode: 0o600 });
  vps.authorizeAdmin(admin.public);
  const sshFile = join(dir, 'docker-compose.ssh.yml');
  const env = () =>
    new Map(
      readFileSync(join(dir, '.env'), 'utf8')
        .split('\n')
        .map((line) => line.split(/=(.*)/s).slice(0, 2) as [string, string])
        .filter(([name]) => name),
    );
  let gateway: InstanceType<typeof ssh2.Client> | null = null;
  try {
    const { window } = await launch();
    await window.getByTestId('sync-indicator').click();
    const card = window.getByTestId('sync-dialog').getByTestId('server-card');
    await expect(card.getByTestId('server-state')).toHaveText('Running');
    const relay = card.getByTestId('server-relay');
    await relay.getByTestId('server-relay-open').click();
    await relay.getByTestId('server-relay-host-input').fill(vps.host);
    await relay.getByTestId('server-relay-port').fill(String(vps.port));
    await relay.getByTestId('server-relay-user').fill(vps.user);
    await relay.getByTestId('server-relay-probe').click();
    await expect(relay.getByTestId('server-relay-fingerprint')).toHaveText(vps.fingerprint);
    await relay.getByTestId('server-relay-auth-key').check();
    await relay.getByTestId('server-relay-key-path').fill(keyFile);
    await shot(window, 'server-4-relay-setup');
    docker.clear();
    await relay.getByTestId('server-relay-setup').click();

    // Set up: the server has the relay, its gateway kept off the network, and is recreated.
    await expect(relay.getByTestId('server-relay-host')).toHaveText(
      `${vps.user}@${vps.host}:${vps.port}`,
      { timeout: 30_000 },
    );
    const settings = env();
    expect(settings.get('SSH_RELAY_HOST')).toBe(vps.host);
    expect(settings.get('SSH_RELAY_FINGERPRINT')).toBe(vps.fingerprint);
    expect(settings.get('SSH_BIND')).toBe('127.0.0.1');
    expect(existsSync(sshFile)).toBe(true);
    expect(docker.log()).toContain(`-f ${sshFile} --env-file`);
    expect(readFileSync(join(vps.home, '.ssh', 'authorized_keys'), 'utf8')).toContain(
      `workspace-relay-${settings.get('SSH_RELAY_ID')}-join`,
    );
    // Nothing listens at the VPS yet (the stand-in docker runs no server).
    await expect(relay).toHaveAttribute('data-state', 'offline');
    await expect(relay).toContainText('isn’t connected to it');

    // The server's gateway connects with its key: the relay is up.
    gateway = new ssh2.Client();
    await new Promise<void>((resolve, reject) =>
      gateway!
        .on('ready', () => resolve())
        .on('error', reject)
        .connect({
          host: vps.host,
          port: vps.port,
          username: vps.user,
          privateKey: keyFromBody(settings.get('SSH_RELAY_KEY')!),
        }),
    );
    gateway.on('tcp connection', (_info, accept) => accept().write('SSH-2.0-gateway\r\n'));
    await new Promise<void>((resolve, reject) =>
      gateway!.forwardIn('127.0.0.1', Number(settings.get('SSH_RELAY_REMOTE_PORT')), (error) =>
        error ? reject(error) : resolve(),
      ),
    );
    await relay.getByTestId('server-relay-check').click();
    await expect(relay).toHaveAttribute('data-state', 'connected');
    await expect(relay.getByTestId('server-relay-state')).toHaveText('Connected');
    await shot(window, 'server-5-relay');

    // Stopped: the settings and the gateway go; the command to clean the VPS is shown.
    docker.clear();
    await relay.getByTestId('server-relay-remove').click();
    await expect(relay.getByTestId('server-relay-command')).toHaveText(
      `sed -i '/workspace-relay-${settings.get('SSH_RELAY_ID')}/d' ~/.ssh/authorized_keys`,
    );
    expect([...env().keys()].filter((name) => name.startsWith('SSH_RELAY'))).toEqual([]);
    expect(env().has('SSH_BIND')).toBe(false);
    expect(existsSync(sshFile)).toBe(false);
  } finally {
    gateway?.end();
    delete process.env.WORKSPACE_DOCKER;
    await server.close();
    await vps.stop();
  }
});
