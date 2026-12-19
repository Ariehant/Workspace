/**
 * Teammates through a VPS relay (skipped where OpenSSH's sshd isn't installed): a real sshd
 * stands for the VPS, with the relay's two restricted keys. The server keeps a reverse forward
 * up to it and its gateway isn't reachable any other way; the teammate's invite code carries
 * the relay, and their desktop joins and syncs through it.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Page } from '@playwright/test';
import { decodeInviteCode, keyBody, relayAuthorizedKeys } from '@workspace/core';
import { SSHD, startSshd, type TestSshd } from '../../server/src/ssh/test-sshd';
import { seedWorkspace, startTestServer, type TestServer } from '../../server/src/testing';
import { expect, launchApp, sidebarTitles, test, type Launched } from './helpers';
import { newSshKeyPair } from '../src/main/ssh-keys';

test.describe.configure({ mode: 'serial' });
test.skip(!SSHD, 'needs OpenSSH’s sshd');

const PASSWORD = 'correct horse battery';
let server: TestServer | null = null;
let sshd: TestSshd | null = null;
let root: string;
let bob: Launched | null = null;

const freePort = () =>
  new Promise<number>((resolve) => {
    const probe = createServer().listen(0, '127.0.0.1', () => {
      const { port } = probe.address() as { port: number };
      probe.close(() => resolve(port));
    });
  });

test.beforeAll(async () => {
  test.setTimeout(180_000);
  root = mkdtempSync(join(tmpdir(), 'workspace-ssh-relay-'));
  sshd = await startSshd();
  const relayPair = newSshKeyPair();
  const joinPair = newSshKeyPair();
  const remotePort = await freePort();
  sshd!.authorize(
    relayAuthorizedKeys({
      relayKey: relayPair.public,
      joinKey: joinPair.public,
      remotePort,
      id: 'e2e',
    }),
  );
  server = await startTestServer({
    SSH_PORT: String(await freePort()),
    SIGNUP: 'invite',
    SSH_RELAY_HOST: sshd!.host,
    SSH_RELAY_PORT: String(sshd!.port),
    SSH_RELAY_USER: sshd!.user,
    SSH_RELAY_FINGERPRINT: sshd!.fingerprint,
    SSH_RELAY_REMOTE_PORT: String(remotePort),
    SSH_RELAY_KEY: keyBody(relayPair.private),
    SSH_RELAY_JOIN_KEY: keyBody(joinPair.private),
  });
});

test.afterAll(async () => {
  await bob?.app.close().catch(() => {});
  await server?.stop();
  await sshd?.stop();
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

test('a teammate joins through the VPS relay with an invite code', async () => {
  test.setTimeout(180_000);
  const ada = await seedWorkspace(server!.base, 'Ada');
  // The server is connected to the relay.
  await expect
    .poll(
      async () =>
        (await api<{ relay: { state: string } | null }>('GET', '/api/ssh/info', ada.user.token))
          .relay?.state,
      { timeout: 30_000 },
    )
    .toBe('connected');
  const { invites } = await api<{ invites: { code: string | null }[] }>(
    'POST',
    `/api/workspaces/${ada.workspaceId}/invites`,
    ada.user.token,
    { emails: ['bob@lab.io'], role: 'member' },
  );
  const code = invites[0]!.code!;
  // No address of the server's own: only the relay.
  const decoded = decodeInviteCode(code)!;
  expect(decoded.host).toBe('');
  expect(decoded.relay).toMatchObject({
    host: sshd!.host,
    port: sshd!.port,
    fingerprint: sshd!.fingerprint,
  });

  bob = await launchApp(join(root, 'bob'));
  let window = bob.window;
  await indicator(window).click();
  const dialog = window.getByTestId('sync-dialog');
  await dialog.getByTestId('sync-join-open').click();
  await dialog.getByTestId('sync-join-code').fill(code);
  await expect(dialog.getByTestId('sync-join-summary')).toContainText(
    `through the relay ${sshd!.host}:${sshd!.port}`,
  );
  await dialog.getByTestId('sync-join-name').fill('Bob');
  await dialog.getByTestId('sync-join-password').fill(PASSWORD);
  await dialog.getByTestId('sync-join').click();
  await dialog.getByTestId('sync-remote-Lab').click();
  await dialog.getByTestId('sync-replace').check();
  const closed = bob.app.waitForEvent('close');
  await dialog.getByTestId('sync-start').click();
  await closed;

  // After the restart: through the relay again, with this computer's own key.
  bob = await launchApp(join(root, 'bob'));
  window = bob.window;
  await expect(indicator(window)).toHaveText('Synced', { timeout: 30_000 });
  await expect(sidebarTitles(window).filter({ hasText: /^Calendars$/ })).toHaveCount(1);
  await indicator(window).click();
  const row = window.getByTestId('team-servers').getByTestId('saved-server');
  await expect(row.getByTestId('saved-server-name')).toHaveText('Lab');
  await expect(row.getByTestId('saved-server-owner')).toContainText('Ada’s workspace');
  await expect(row).toContainText(`through the relay ${sshd!.host}`);
  await expect(row.getByTestId('saved-server-ssh')).toHaveAttribute('data-state', 'connected');
});
