/**
 * Encrypted teamspaces in the browser. Ada's browser loads the secure core (WASM, under the
 * app's CSP), becomes a device, makes the teamspace's first key, and what she writes there
 * reaches the server sealed: its database never holds the words.
 */
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { expect, test, type Page } from '@playwright/test';
import { startServer, type TestServer } from './server';

let server: TestServer;

/** The app is built with the secure core only where `build:native` ran first. */
const coreBuilt = existsSync(
  fileURLToPath(new URL('../../../packages/native/dist/wasm-web/ws_wasm.js', import.meta.url)),
);
test.skip(
  !coreBuilt,
  'the secure core is not built (pnpm --filter @workspace/native build:native)',
);

test.beforeAll(async () => {
  test.setTimeout(120_000);
  server = await startServer({ E2E_TEAMSPACES: 'on' });
});
test.afterAll(async () => {
  await server?.stop();
});

async function signUp(page: Page, name: string, email: string) {
  await page.getByLabel('Name').fill(name);
  await page.getByLabel('Email').fill(email);
  await page.getByLabel('Password').fill('correct horse battery');
  await page.getByRole('button', { name: 'Create account' }).click();
}

/** The API, as the signed-in page. */
function api<T>(page: Page, method: string, path: string, body?: unknown): Promise<T> {
  return page.evaluate(
    async ([method, path, body]) => {
      const response = await fetch(path as string, {
        method: method as string,
        headers: {
          'x-workspace-client': 'web',
          ...(body === null ? {} : { 'content-type': 'application/json' }),
        },
        body: body === null ? undefined : JSON.stringify(body),
      });
      return response.json();
    },
    [method, path, body ?? null] as const,
  ) as Promise<T>;
}

/** Does the server's database hold this text anywhere in its docs' updates? */
function stored(text: string): boolean {
  const hex = Buffer.from(text).toString('hex');
  const out = spawnSync(
    'psql',
    [
      server.databaseUrl,
      '-tAc',
      `SELECT count(*) FROM doc_updates WHERE position('\\x${hex}'::bytea in data) > 0`,
    ],
    { encoding: 'utf8' },
  );
  if (out.status !== 0) throw new Error(out.stderr);
  return Number(out.stdout.trim()) > 0;
}

test('a page of an encrypted teamspace reaches the server sealed', async ({ browser }) => {
  test.setTimeout(120_000);
  const ada = await browser.newPage();
  const errors: string[] = [];
  ada.on('pageerror', (error) => errors.push(String(error)));
  ada.on('console', (m) => {
    if (m.type() === 'error' && /Content Security Policy|WebAssembly/i.test(m.text())) {
      errors.push(m.text());
    }
  });
  await ada.goto(server.base);
  await signUp(ada, 'Ada', 'ada@lab.io');
  await ada.getByPlaceholder('New workspace name').fill('Robotics lab');
  await ada.getByRole('button', { name: 'Create' }).click();
  await expect(ada.getByTestId('sidebar-page-title')).toHaveText(['Getting started']);

  const { workspaces } = await api<{ workspaces: { id: string }[] }>(ada, 'GET', '/api/workspaces');
  const workspaceId = workspaces[0]!.id;
  const { scope } = await api<{ scope: { id: string } }>(
    ada,
    'POST',
    `/api/workspaces/${workspaceId}/teamspaces`,
    { name: 'Vault', encrypted: true },
  );

  // Her browser registers as a device and makes the teamspace's first key.
  const devices = () =>
    api<{ devices: { id: string }[] }>(ada, 'GET', '/api/devices').then((r) => r.devices);
  await expect.poll(devices, { timeout: 20_000 }).toHaveLength(1);
  const device = (await devices())[0]!.id;
  await expect
    .poll(
      async () =>
        (
          await api<{ envelopes?: { epoch: number }[] }>(
            ada,
            'GET',
            `/api/workspaces/${workspaceId}/scopes/${scope.id}/keys?device=${device}`,
          )
        ).envelopes?.map((e) => e.epoch),
      { timeout: 20_000 },
    )
    .toEqual([1]);

  // A page in it: shown to her as written, stored sealed.
  await ada.getByRole('button', { name: 'Add a page to Vault' }).click({ force: true });
  await ada.getByLabel('Page title').fill('Gripper torque limits');
  await ada.getByLabel('Page title').press('Enter');
  await ada.keyboard.insertText('Wrist joint stays under 4.2 Nm.');
  await expect(ada.getByText('Wrist joint stays under 4.2 Nm.')).toBeVisible();
  // Outside it, as before.
  await ada.getByRole('button', { name: 'New page' }).click();
  await ada.getByLabel('Page title').fill('Lunch rota');
  await ada.getByLabel('Page title').press('Enter');
  await ada.keyboard.insertText('Pizza on Fridays.');
  await expect.poll(() => stored('Pizza on Fridays.'), { timeout: 20_000 }).toBe(true);
  expect(stored('Wrist joint stays under 4.2 Nm.')).toBe(false);
  expect(stored('Gripper torque limits')).toBe(false);

  // After a reload it opens again (from the server, under her kept device).
  await ada.reload();
  await ada.getByTestId('sidebar-page-title').getByText('Gripper torque limits').click();
  await expect(ada.getByText('Wrist joint stays under 4.2 Nm.')).toBeVisible({ timeout: 20_000 });
  expect(await devices()).toHaveLength(1);
  expect(errors).toEqual([]);
});
