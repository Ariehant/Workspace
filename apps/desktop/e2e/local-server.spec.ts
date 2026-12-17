/**
 * Settings → Sync → "Set up a server on this computer": with Docker usable, the app writes the
 * server's settings (new secrets, a free port), downloads the newest image there is, starts the
 * stack, waits until it answers, then asks for the admin account and the workspace to upload.
 * Against a stand-in `docker` (WORKSPACE_DOCKER) that notes what it's asked, and a stand-in
 * server on the port the settings name.
 */
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { expect, test } from './helpers';

const REPO = 'ghcr.io/ariehant/workspace-server';

/** A `docker` that has only the `main` image, and notes each command in `log`. */
function fakeDocker(dir: string) {
  const log = join(dir, 'docker.log');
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
  compose) echo "Container workspace-local-server-1 Started" ;;
esac
`,
    { mode: 0o755 },
  );
  writeFileSync(log, '');
  return { script, log: () => readFileSync(log, 'utf8') };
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
  const server = await standIn(() => docker.log().includes('compose'));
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
    expect(commands.at(-1)).toBe(
      `compose --project-directory ${dir} -f ${join(dir, 'docker-compose.yml')} --env-file ${join(dir, '.env')} up -d --remove-orphans`,
    );
    const env = readFileSync(join(dir, '.env'), 'utf8');
    expect(env).toContain(`PORT=${server.port}\n`);
    expect(env).toContain('SMTP_FROM=a@b.c\n');
    expect(env).toContain(`SERVER_IMAGE=${REPO}:main\n`);
    expect(env).toMatch(/^POSTGRES_PASSWORD=[A-Za-z0-9]{40}$/m);
    expect(env).toMatch(/^SECRETS_KEY=[A-Za-z0-9]{40}$/m);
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
