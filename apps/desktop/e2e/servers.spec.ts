/**
 * Saved servers: a desktop syncs with one server, adds another, and switches back without
 * typing the address or the password again (the pages stay on this computer each time). Then
 * the first server's machine over SSH: its host key checked, access set up with the password
 * once, Stop / Start, and forgetting it. Against two real servers and a stand-in SSH machine.
 */
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Page } from '@playwright/test';
import { startTestServer, type TestServer } from '../../server/src/testing';
import { startSshHost, type SshHost } from '../src/main/testing/ssh-host';
import { editor, expect, launchApp, sidebarTitles, test, type Launched } from './helpers';

test.describe.configure({ mode: 'serial' });

const MANUAL = { WORKSPACE_SYNC_AUTO: '0' };
const PASSWORD = 'correct horse battery';

let lab: TestServer | null = null;
let home: TestServer | null = null;
let ssh: SshHost | null = null;
let root: string;
let app: Launched | null = null;

test.beforeAll(async () => {
  test.setTimeout(180_000);
  [lab, home] = await Promise.all([startTestServer(), startTestServer()]);
  ssh = await startSshHost();
  root = mkdtempSync(join(tmpdir(), 'workspace-servers-'));
});

test.afterAll(async () => {
  await app?.app.close().catch(() => {});
  await Promise.all([lab?.stop(), home?.stop(), ssh?.close()]);
  if (root) rmSync(root, { recursive: true, force: true });
});

const indicator = (window: Page) => window.getByTestId('sync-indicator');

/** On a new server: make the admin account and upload this workspace as `name`. */
async function uploadTo(window: Page, server: TestServer, name: string) {
  const dialog = window.getByTestId('sync-dialog');
  // The address field (the status view, still showing while a switch finishes, has the
  // current server under the same test id).
  await dialog.locator('input[data-testid="sync-server"]').fill(server.base);
  await dialog.getByRole('button', { name: 'Continue' }).click();
  await dialog.getByTestId('sync-name').fill('Ada');
  await dialog.getByTestId('sync-email').fill('ada@lab.io');
  await dialog.getByTestId('sync-password').fill(PASSWORD);
  await dialog.getByTestId('sync-sign-in').click();
  await dialog.getByTestId('sync-workspace-name').fill(name);
  await dialog.getByTestId('sync-start').click();
  await expect(dialog).toBeHidden();
  await expect(indicator(window)).toHaveText('Synced', { timeout: 20_000 });
}

test('a desktop adds a second server, and switches back without signing in again', async () => {
  test.setTimeout(150_000);
  app = await launchApp(join(root, 'a'), MANUAL);
  const window = app.window;
  await window.getByRole('button', { name: 'New page' }).click();
  await window.getByLabel('Page title').fill('Gearbox');
  await window.getByLabel('Page title').press('Enter');
  await expect(editor(window)).toBeFocused();
  await window.keyboard.type('Ratio 1:50.');

  await indicator(window).click();
  await uploadTo(window, lab!, 'Lab');

  // The first server is saved, in use.
  await indicator(window).click();
  const dialog = window.getByTestId('sync-dialog');
  const servers = dialog.getByTestId('saved-servers');
  await expect(servers.getByTestId('saved-server-current')).toHaveCount(1);
  await expect(servers).toContainText(lab!.base);

  // Another server: say what happens to this one first.
  await servers.getByTestId('saved-server-add').click();
  await expect(servers.getByTestId('saved-server-confirm')).toContainText('Stop syncing Lab');
  await servers.getByTestId('saved-server-confirm-switch').click();
  // The first server's members doc isn't this one's: the server sends its own back, and the
  // window reloads with it.
  const reloaded = window.waitForEvent('load');
  await uploadTo(window, home!, 'Home');
  await reloaded;
  await expect(sidebarTitles(window).filter({ hasText: /^Gearbox$/ })).toHaveCount(1);

  // Back to the first: no address, no password; its workspace, merged with this one.
  await indicator(window).click();
  const labRow = servers.getByTestId('saved-server').filter({ hasText: lab!.base });
  await expect(labRow).toContainText('ada@lab.io');
  // Named by its workspace (theirs: they uploaded it), with the team's connections: a server
  // run elsewhere isn't this computer's.
  await expect(labRow.getByTestId('saved-server-name')).toHaveText('Lab');
  await expect(labRow.getByTestId('saved-server-owner')).toContainText('Your workspace');
  await expect(servers.getByTestId('team-servers-heading')).toContainText(
    'Team shared connections & workspaces',
  );
  await labRow.getByTestId('saved-server-switch').click();
  await servers.getByTestId('saved-server-confirm-switch').click();
  await expect(dialog).toContainText(`on ${lab!.base}`);
  await expect(dialog.getByTestId('sync-email')).toHaveCount(0);
  await dialog.getByTestId('sync-remote-Lab').click();
  const reloadedAgain = window.waitForEvent('load');
  await dialog.getByTestId('sync-start').click();
  await expect(dialog).toBeHidden();
  await reloadedAgain;
  await expect(indicator(window)).toHaveText('Synced', { timeout: 20_000 });
  await indicator(window).click();
  await expect(dialog.getByTestId('sync-server')).toHaveText(lab!.base);
  await expect(dialog.getByTestId('sync-workspace')).toHaveText('Lab');
});

test('the first server’s machine over SSH: host key, access, Stop, Start, forget', async () => {
  test.setTimeout(120_000);
  const window = app!.window;
  const dialog = window.getByTestId('sync-dialog');
  if (!(await dialog.isVisible())) await indicator(window).click();
  const labRow = dialog
    .getByTestId('saved-servers')
    .getByTestId('saved-server')
    .filter({ hasText: lab!.base });
  await labRow.getByTestId('saved-server-machine').click();
  await labRow.getByTestId('remote-host').fill('127.0.0.1');
  await labRow.getByTestId('remote-port').fill(String(ssh!.port));
  await labRow.getByTestId('remote-user').fill('admin');
  await labRow.getByTestId('remote-probe').click();
  await expect(labRow.getByTestId('remote-fingerprint')).toHaveText(`SHA256:${ssh!.fingerprint}`);
  await labRow.getByTestId('remote-password').fill('correct horse');
  await labRow.getByTestId('remote-setup').click();

  // Set up: the app's key is in that account's authorized_keys; the server answers.
  const card = labRow.getByTestId('remote-card');
  await expect(card.getByTestId('remote-state')).toHaveText('Running', { timeout: 20_000 });
  if (process.env.WORKSPACE_SHOTS) {
    await labRow.screenshot({ path: join(process.env.WORKSPACE_SHOTS, 'vps-server-card.png') });
  }
  const keys = join(ssh!.home, '.ssh', 'authorized_keys');
  expect(readFileSync(keys, 'utf8')).toContain('workspace-desktop');

  await card.getByTestId('remote-stop').click();
  await expect(card.getByTestId('remote-state')).toHaveText('Stopped');
  expect(ssh!.up()).toBe(false);
  await card.getByTestId('remote-start').click();
  await expect(card.getByTestId('remote-state')).toHaveText('Running');
  expect(ssh!.log()).toContain('compose -p workspace start');

  // Forget: the key comes out of authorized_keys, and setting up shows again.
  await card.getByTestId('remote-forget').click();
  await expect(labRow.getByTestId('remote-setup-form')).toBeVisible();
  expect(existsSync(keys) && readFileSync(keys, 'utf8')).not.toContain('workspace-desktop');
});

test('forgetting the other server', async () => {
  const window = app!.window;
  const dialog = window.getByTestId('sync-dialog');
  if (!(await dialog.isVisible())) await indicator(window).click();
  const servers = dialog.getByTestId('saved-servers');
  const homeRow = servers.getByTestId('saved-server').filter({ hasText: home!.base });
  await homeRow.getByTestId('saved-server-remove').click();
  await expect(homeRow).toHaveCount(0);
  await expect(servers.getByTestId('saved-server')).toHaveCount(1);
});
