/**
 * The README's screenshots of the app directory and a Microsoft 365 app: Settings →
 * Integrations with the directory by family (Google Workspace, Microsoft 365, more apps), and
 * `@onedrive` drilled into a folder of a robotics lab's files, through a stand-in for Microsoft
 * and Graph. Skipped unless asked for (build the web app first):
 *
 *   README_SHOTS=../../docs/images npx playwright test e2e/readme-shots-apps.spec.ts
 */
import { resolve } from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import { startFakeMail, type FakeMail } from '@workspace/mail/testing';
import { startServer, type TestServer } from './server';

const out = process.env.README_SHOTS ? resolve(process.env.README_SHOTS) : null;
test.skip(!out, 'Only when making the README screenshots (README_SHOTS=<dir>)');

const viewport = { width: 1440, height: 900 };
const ADA = 'ada@contoso.example';
const DOCS = 'https://contoso-my.sharepoint.com/personal/ada/Documents';
let server: TestServer;
let fake: FakeMail;

/** A OneDrive item: a folder (with how many inside) or a file. */
const item = (id: string, name: string, path: string, folder?: number) => ({
  id,
  name,
  ...(folder === undefined ? { file: {} } : { folder: { childCount: folder } }),
  parentReference: { driveId: 'd1' },
  webUrl: `${DOCS}/${encodeURI(path)}`,
  lastModifiedDateTime: '2026-12-18T10:00:00Z',
});

test.beforeAll(async () => {
  if (!out) return;
  test.setTimeout(120_000);
  fake = await startFakeMail();
  fake.addAccount({
    provider: 'outlook',
    email: ADA,
    name: 'Ada',
    threads: [],
    graph: {
      '/me/drive/root/children': {
        value: [
          item('f1', 'Gripper v3', 'Gripper v3', 6),
          item('f2', 'Lab reports', 'Lab reports', 12),
          item('f3', 'Field trials', 'Field trials', 4),
          item('w1', 'Lab budget 2027.xlsx', 'Lab budget 2027.xlsx'),
          item('w2', 'Safety checklist.docx', 'Safety checklist.docx'),
        ],
      },
      '/me/drive/sharedWithMe': { value: [] },
      '/drives/d1/items/f1/children': {
        value: [
          item('g1', 'CAD', 'Gripper v3/CAD', 9),
          item('g2', 'Firmware', 'Gripper v3/Firmware', 3),
          item('g3', 'Arm spec.docx', 'Gripper v3/Arm spec.docx'),
          item('g4', 'Wiring.xlsx', 'Gripper v3/Wiring.xlsx'),
          item('g5', 'Grip force tests.xlsx', 'Gripper v3/Grip force tests.xlsx'),
          item('g6', 'Design review.pptx', 'Gripper v3/Design review.pptx'),
        ],
      },
    },
  });
  fake.signInAs('outlook', ADA);
  server = await startServer({
    SIGNUP: 'open',
    PLUGIN_ALLOW_PRIVATE: 'true',
    PLUGIN_ALLOW_HTTP: 'true',
    BUILTIN_OAUTH_MICROSOFT_CLIENT_ID: 'ms-shots',
    BUILTIN_OAUTH_MICROSOFT_CLIENT_SECRET: 'ms-shh',
    BUILTIN_OAUTH_GOOGLE_CLIENT_ID: 'google-shots',
    BUILTIN_OAUTH_GOOGLE_CLIENT_SECRET: 'google-shh',
    ...fake.urls,
  });
});
test.afterAll(async () => {
  await server?.stop();
  await fake?.close();
});

async function shot(page: Page, name: string) {
  await page.waitForTimeout(600);
  await page.screenshot({ path: `${out}/${name}.png` });
}

test('README screenshots: the app directory and OneDrive drilled into', async ({ browser }) => {
  test.setTimeout(180_000);
  const context = await browser.newContext({ viewport, deviceScaleFactor: 2 });
  const ada = await context.newPage();
  await ada.goto(server.base);
  await ada.getByLabel('Name').fill('Ada');
  await ada.getByLabel('Email').fill('ada@lab.io');
  await ada.getByLabel('Password').fill('correct horse battery');
  await ada.getByRole('button', { name: 'Create account' }).click();
  await ada.getByPlaceholder('New workspace name').fill('Robotics lab');
  await ada.getByRole('button', { name: 'Create' }).click();
  await expect(ada.getByTestId('sidebar-page-title')).toHaveText(['Getting started']);

  // OneDrive on and connected; the directory below it, by family.
  await ada.keyboard.press('Control+,');
  await ada.getByRole('tab', { name: 'Integrations' }).click();
  const apps = ada.getByTestId('integrations');
  const directory = apps.getByTestId('integration-directory');
  await directory.getByRole('button', { name: 'Turn on OneDrive' }).click();
  const onedrive = apps.getByTestId('integration').filter({ hasText: 'OneDrive' });
  const [tab] = await Promise.all([
    context.waitForEvent('page'),
    onedrive.getByRole('button', { name: 'Connect OneDrive' }).click(),
  ]);
  await expect(tab.getByRole('heading', { name: 'Connected OneDrive' })).toBeVisible({
    timeout: 15_000,
  });
  await tab.close();
  await ada.bringToFront();
  await ada.evaluate(() => window.dispatchEvent(new Event('focus')));
  await expect(onedrive.getByTestId('integration-status')).toHaveText('Connected', {
    timeout: 15_000,
  });
  await apps.getByRole('tab', { name: 'Browse' }).click();
  await expect(directory.getByTestId('directory-family').locator('h5')).toHaveText([
    'Google Workspace',
    'Microsoft 365',
    'More apps',
  ]);
  await directory.evaluate((e) => e.scrollIntoView({ block: 'start' }));
  await shot(ada, 'integration-directory');
  await ada.keyboard.press('Escape');

  // A page about the gripper; `@onedrive` → My files → Gripper v3.
  await ada.getByTestId('sidebar-page-title').filter({ hasText: 'Getting started' }).click();
  await ada.getByRole('button', { name: 'New page', exact: true }).click();
  await ada.getByLabel('Page title').fill('Gripper v3 design review');
  await ada.getByLabel('Page title').press('Enter');
  const editor = ada.getByTestId('page-editor').first();
  await expect(editor).toBeFocused();
  await ada.keyboard.type('Agenda for Friday: grip force results, wiring changes and the CAD.');
  await ada.keyboard.press('Enter');
  await ada.keyboard.type('Files: @oned');
  await ada
    .getByTestId('mention-menu')
    .getByRole('option', { name: /OneDrive/ })
    .click();
  const picker = ada.getByTestId('smart-picker');
  const items = picker.getByTestId('smart-picker-item');
  await expect(items).toHaveText([/My files/, /Shared with me/], { timeout: 15_000 });
  await ada.keyboard.press('Enter');
  // Folders first, by name.
  await expect(items.nth(1)).toHaveText(/Gripper v3/, { timeout: 15_000 });
  await ada.keyboard.press('ArrowDown');
  await ada.keyboard.press('ArrowRight');
  await expect(picker.getByTestId('smart-picker-trail')).toHaveText(/My files.*Gripper v3/);
  await expect(items).toHaveCount(6, { timeout: 15_000 });
  await ada.keyboard.press('ArrowDown');
  await ada.keyboard.press('ArrowDown');
  await shot(ada, 'integration-onedrive');
  await context.close();
});
