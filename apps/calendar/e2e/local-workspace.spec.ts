/**
 * This computer's Workspace: the calendar and the Workspace desktop on one computer, no
 * server. Both go through the local hub (packages/hub): the calendar finds the desktop's
 * workspace, shows a database's dated rows, and an event changed on either side shows on the
 * other. Needs the desktop built too (`pnpm --filter @workspace/desktop build`).
 */
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { _electron as electron, type ElectronApplication, type Page } from '@playwright/test';
import { addDays, startOfWeek, today } from '../src/shared/dates';
import { closeApp, expect, launchApp, test } from './helpers';

const desktopDir = fileURLToPath(new URL('../../desktop', import.meta.url));
const electronPath = createRequire(import.meta.url)('electron') as string;
const week = startOfWeek(today(), 1);
const day = (i: number) => addDays(week, i);

type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

/** The Workspace desktop on its own data dir, with the shared hub dir. */
async function launchDesktop(dataDir: string, hubDir: string) {
  const args = [desktopDir];
  if (process.getuid?.() === 0) args.push('--no-sandbox');
  const app = await electron.launch({
    executablePath: electronPath,
    args,
    env: {
      ...process.env,
      WORKSPACE_DATA_DIR: dataDir,
      WORKSPACE_E2E: '1',
      WORKSPACE_HUB_DIR: hubDir,
      WORKSPACE_HUB_IDLE_MS: '3000',
    },
    timeout: 40_000,
  });
  const window = await app.firstWindow();
  await expect(window.getByRole('button', { name: 'New page' })).toBeVisible({ timeout: 30_000 });
  return { app, window };
}

/** The hub's `/v1` API for a workspace, as the apps use it (its address and token in hub.json). */
function hubApi(hubDir: string) {
  const hub = () => JSON.parse(readFileSync(join(hubDir, 'hub.json'), 'utf8')) as Json;
  const call = async (method: string, path: string, body?: object) => {
    const { port, token } = hub();
    const res = await fetch(`http://127.0.0.1:${port}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        'notion-version': '2022-06-28',
        ...(body && { 'content-type': 'application/json' }),
      },
      body: body && JSON.stringify(body),
    });
    const json = (await res.json()) as Json;
    if (!res.ok) throw new Error(`${method} ${path}: ${res.status} ${JSON.stringify(json)}`);
    return json;
  };
  return {
    workspaces: async () => (await call('GET', '/hub/info')).workspaces as Json[],
    v1: (workspaceId: string, method: string, path: string, body?: object) =>
      call(method, `/w/${workspaceId}/v1${path}`, body),
  };
}

async function quickFind(window: Page, text: string) {
  await window.keyboard.press('Control+k');
  await window.getByLabel('Search pages').fill(text);
  return window.getByTestId('quick-find-result').filter({ hasText: text });
}

test('the calendar and the desktop share this computer’s Workspace through the hub', async ({
  dataDir,
}) => {
  test.setTimeout(150_000);
  const hubDir = join(dataDir, 'hub');
  const apps: ElectronApplication[] = [];
  try {
    // The desktop, with a page.
    const desktop = await launchDesktop(join(dataDir, 'desktop'), hubDir);
    apps.push(desktop.app);
    const D = desktop.window;
    await D.getByRole('button', { name: 'New page' }).click();
    await D.getByLabel('Page title').fill('Robots');
    await D.getByLabel('Page title').press('Enter');

    // A database with dates under it (made through the hub, as an app would).
    const hub = hubApi(hubDir);
    let workspaceId = '';
    let robots = '';
    await expect
      .poll(
        async () => {
          const [workspace] = await hub.workspaces().catch(() => []);
          if (!workspace) return false;
          workspaceId = workspace.id as string;
          const found = await hub.v1(workspaceId, 'POST', '/search', { query: 'Robots' });
          robots = (found.results as Json[])[0]?.id ?? '';
          return robots !== '';
        },
        { timeout: 20_000 },
      )
      .toBe(true);
    const db = await hub.v1(workspaceId, 'POST', '/databases', {
      parent: { page_id: robots },
      title: [{ text: { content: 'Builds' } }],
      properties: { Name: { title: {} }, When: { date: {} } },
    });
    await hub.v1(workspaceId, 'POST', '/pages', {
      parent: { database_id: db.id },
      properties: {
        Name: { title: [{ text: { content: 'Gearbox review' } }] },
        When: { date: { start: `${day(1)}T10:00`, end: `${day(1)}T11:00` } },
      },
    });

    // The calendar finds the desktop's workspace: no server, no token.
    const calendar = await launchApp(join(dataDir, 'calendar'), { WORKSPACE_HUB_DIR: hubDir });
    apps.push(calendar.app);
    const C = calendar.window;
    await C.getByRole('main').getByRole('button', { name: 'Connect Workspace' }).click();
    const dialog = C.getByRole('dialog', { name: 'Connect Workspace' });
    await dialog.getByTestId(`connect-local-${workspaceId}`).click();
    await dialog.getByRole('checkbox', { name: 'Builds' }).check();
    await dialog.getByRole('button', { name: 'Next' }).click();
    await expect(dialog.getByLabel('Date property')).toHaveValue(/.+/);
    await dialog.getByRole('button', { name: 'Add calendar' }).click();
    await expect(dialog).toBeHidden();
    const sidebar = C.getByRole('navigation', { name: 'Sidebar' });
    await expect(sidebar.getByRole('region', { name: 'This computer' })).toContainText('Builds');
    const grid = C.getByRole('region', { name: 'Calendar' });
    await expect(grid.getByRole('button', { name: /^Gearbox review, 10:00/ })).toBeVisible();

    // Renamed in the calendar: the desktop has it at once.
    await grid.getByRole('button', { name: /^Gearbox review, 10:00/ }).click();
    const panel = C.getByRole('complementary', { name: 'Event' });
    await panel.getByLabel('Title').fill('Gearbox design review');
    await C.keyboard.press('Enter');
    await expect(await quickFind(D, 'Gearbox design review')).toHaveCount(1, { timeout: 20_000 });

    // Renamed in the desktop: the calendar shows it on its next sync.
    await (await quickFind(D, 'Gearbox design review')).first().click();
    await expect(D.getByLabel('Page title')).toHaveValue('Gearbox design review');
    await D.getByLabel('Page title').fill('Gearbox sign-off');
    await expect(grid.getByRole('button', { name: /^Gearbox sign-off, 10:00/ })).toBeVisible({
      timeout: 20_000,
    });
  } finally {
    for (const app of apps.reverse()) await closeApp(app);
  }
});
