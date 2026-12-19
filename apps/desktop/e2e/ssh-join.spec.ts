/**
 * Teammates over SSH: a server with its SSH gateway on, and no https address. The admin makes
 * an invite code; the teammate's desktop joins with it (the gateway's key checked, the invite
 * as a one-time password, then this computer's own key), takes the workspace, and keeps
 * syncing through the tunnel after a restart. Removing the teammate cuts the tunnel off.
 */
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Page } from '@playwright/test';
import { decodeInviteCode } from '@workspace/core';
import { seedWorkspace, startTestServer, type TestServer } from '../../server/src/testing';
import { expect, launchApp, sidebarTitles, test, type Launched } from './helpers';

test.describe.configure({ mode: 'serial' });

const PASSWORD = 'correct horse battery';
let server: TestServer | null = null;
let root: string;
let bob: Launched | null = null;

/** Screenshots for the docs, when WORKSPACE_SHOTS names a folder. */
async function shot(window: Page, name: string) {
  const dir = process.env.WORKSPACE_SHOTS;
  if (!dir) return;
  mkdirSync(dir, { recursive: true });
  await window.waitForTimeout(250);
  await window.screenshot({ path: join(dir, `${name}.png`) });
}

const freePort = () =>
  new Promise<number>((resolve) => {
    const probe = createServer().listen(0, '127.0.0.1', () => {
      const { port } = probe.address() as { port: number };
      probe.close(() => resolve(port));
    });
  });

test.beforeAll(async () => {
  test.setTimeout(180_000);
  root = mkdtempSync(join(tmpdir(), 'workspace-ssh-join-'));
  server = await startTestServer({
    SSH_PORT: String(await freePort()),
    SSH_PUBLIC_HOST: '127.0.0.1',
    SIGNUP: 'invite',
  });
});

test.afterAll(async () => {
  await bob?.app.close().catch(() => {});
  await server?.stop();
  if (root) rmSync(root, { recursive: true, force: true });
});

async function api<T = Record<string, unknown>>(
  method: string,
  path: string,
  token: string | null,
  body?: object,
): Promise<T> {
  const res = await fetch(`${server!.base}${path}`, {
    method,
    headers: {
      'x-workspace-client': 'desktop',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...(body ? { 'content-type': 'application/json' } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const json = (await res.json().catch(() => ({}))) as T;
  expect(res.ok, `${method} ${path}: ${res.status} ${JSON.stringify(json)}`).toBe(true);
  return json;
}

const indicator = (window: Page) => window.getByTestId('sync-indicator');

test('a teammate joins over SSH with an invite code, and is cut off when removed', async () => {
  test.setTimeout(180_000);
  // The admin: a workspace with a page, an invite for Bob, and the gateway's details.
  const ada = await seedWorkspace(server!.base, 'Ada');
  // The server makes the code with the invite, as the Members dialog shows it.
  const { invites } = await api<{ invites: { link: string; code: string | null }[] }>(
    'POST',
    `/api/workspaces/${ada.workspaceId}/invites`,
    ada.user.token,
    { emails: ['bob@lab.io'], role: 'member' },
  );
  const info = await api<{ host: string; port: number; fingerprint: string }>(
    'GET',
    '/api/ssh/info',
    ada.user.token,
  );
  const code = invites[0]!.code!;
  expect(decodeInviteCode(code)).toEqual({
    host: info.host,
    port: info.port,
    fingerprint: info.fingerprint,
    token: invites[0]!.link.split('/invite/')[1]!,
    email: 'bob@lab.io',
    workspace: 'Lab',
    owner: 'Ada',
    role: 'editor',
  });

  // Bob's desktop: Join with an invite code.
  bob = await launchApp(join(root, 'bob'));
  let window = bob.window;
  await indicator(window).click();
  const dialog = window.getByTestId('sync-dialog');
  await dialog.getByTestId('sync-join-open').click();
  await dialog.getByTestId('sync-join-code').fill(code);
  await expect(dialog.getByTestId('sync-join-summary')).toContainText(
    'Join Lab (Ada’s workspace) as Editor',
  );
  await expect(dialog.getByTestId('sync-join-summary')).toContainText(info.fingerprint);
  await dialog.getByTestId('sync-join-name').fill('Bob');
  await dialog.getByTestId('sync-join-password').fill(PASSWORD);
  await shot(window, 'ssh-join');
  await dialog.getByTestId('sync-join').click();

  // Signed in through the tunnel: the workspace is there to take.
  await dialog.getByTestId('sync-remote-Lab').click();
  await dialog.getByTestId('sync-replace').check();
  const closed = bob.app.waitForEvent('close');
  await dialog.getByTestId('sync-start').click();
  await closed;

  // After the restart, the tunnel comes back with this computer's key.
  bob = await launchApp(join(root, 'bob'));
  window = bob.window;
  await expect(indicator(window)).toHaveText('Synced', { timeout: 30_000 });
  await expect(sidebarTitles(window).filter({ hasText: /^Calendars$/ })).toHaveCount(1);
  await indicator(window).click();
  // A teammate's workspace: named, with whose it is, under the team's connections.
  const row = window.getByTestId('team-servers').getByTestId('saved-server');
  await expect(row.getByTestId('saved-server-name')).toHaveText('Lab');
  await expect(row.getByTestId('saved-server-owner')).toContainText('Ada’s workspace');
  await expect(row).toContainText(`Over SSH, port ${info.port}`);
  if (process.env.WORKSPACE_SHOTS) {
    await window.waitForTimeout(250);
    await window
      .getByTestId('saved-servers')
      .screenshot({ path: join(process.env.WORKSPACE_SHOTS, 'saved-servers.png') });
  }
  await expect(row.getByTestId('saved-server-ssh')).toHaveAttribute('data-state', 'connected');
  // Not the server's own address: a local one that stands for it.
  await expect(window.getByTestId('sync-server')).not.toHaveText(server!.base);

  // Bob has one key on the server now, and the invite doesn't open the gateway again.
  const login = await api<{ token: string; user: { id: string } }>(
    'POST',
    '/api/auth/login',
    null,
    { email: 'bob@lab.io', password: PASSWORD, client: 'desktop' },
  );
  const keys = await api<{ keys: unknown[] }>('GET', '/api/ssh/keys', login.token);
  expect(keys.keys).toHaveLength(1);

  // Removed from the workspace: the tunnel is closed, and not let in again.
  await api(
    'DELETE',
    `/api/workspaces/${ada.workspaceId}/members/${login.user.id}`,
    ada.user.token,
  );
  await expect(row.getByTestId('saved-server-ssh')).toHaveAttribute(
    'data-state',
    /offline|connecting/,
    {
      timeout: 20_000,
    },
  );
  await expect(row.getByTestId('saved-server-ssh')).toContainText('didn’t let this computer in', {
    timeout: 30_000,
  });
});
