/**
 * The directory by family, and a Microsoft 365 app, in the browser: Ada finds OneDrive under
 * Microsoft 365 (searching the directory), turns it on in one click, signs in with the
 * server's built-in Microsoft sign-in (a stand-in for Microsoft and Graph), then drills into
 * her files from `@` and tags one.
 */
import { expect, test } from '@playwright/test';
import { startFakeMail, type FakeMail } from '@workspace/mail/testing';
import { startServer, type TestServer } from './server';

let server: TestServer;
let fake: FakeMail;
const ADA = 'ada@contoso.example';

test.beforeAll(async () => {
  test.setTimeout(120_000);
  fake = await startFakeMail();
  const spec = {
    id: 'w1',
    name: 'Arm spec.docx',
    file: {},
    parentReference: { driveId: 'd1' },
    webUrl: 'https://contoso-my.sharepoint.com/personal/ada/Documents/Arm%20spec.docx',
  };
  fake.addAccount({
    provider: 'outlook',
    email: ADA,
    name: 'Ada',
    threads: [],
    graph: {
      '/me/drive/root/children': {
        value: [
          spec,
          {
            id: 'f1',
            name: 'Robots',
            folder: { childCount: 1 },
            parentReference: { driveId: 'd1' },
            webUrl: 'https://contoso-my.sharepoint.com/personal/ada/Documents/Robots',
          },
        ],
      },
      '/me/drive/sharedWithMe': { value: [] },
      '/drives/d1/items/f1/children': {
        value: [
          {
            id: 'x1',
            name: 'Wiring.xlsx',
            file: {},
            parentReference: { driveId: 'd1' },
            webUrl: 'https://contoso-my.sharepoint.com/personal/ada/Documents/Robots/Wiring.xlsx',
          },
        ],
      },
    },
  });
  fake.signInAs('outlook', ADA);
  server = await startServer({
    SIGNUP: 'open',
    PLUGIN_ALLOW_PRIVATE: 'true',
    PLUGIN_ALLOW_HTTP: 'true',
    BUILTIN_OAUTH_MICROSOFT_CLIENT_ID: 'ms-e2e',
    BUILTIN_OAUTH_MICROSOFT_CLIENT_SECRET: 'ms-shh',
    ...fake.urls,
  });
});
test.afterAll(async () => {
  await server?.stop();
  await fake?.close();
});

test('OneDrive: found under Microsoft 365, signed in with Microsoft, drilled into from `@`', async ({
  page: ada,
}) => {
  test.setTimeout(150_000);
  await ada.goto(server.base);
  await ada.getByLabel('Name').fill('Ada');
  await ada.getByLabel('Email').fill('ada@lab.io');
  await ada.getByLabel('Password').fill('correct horse battery');
  await ada.getByRole('button', { name: 'Create account' }).click();
  await ada.getByPlaceholder('New workspace name').fill('Robotics lab');
  await ada.getByRole('button', { name: 'Create' }).click();
  await expect(ada.getByTestId('sidebar-page-title')).toHaveText(['Getting started']);

  // The directory by family; searching narrows it.
  await ada.keyboard.press('Control+,');
  await ada.getByRole('tab', { name: 'Integrations' }).click();
  const apps = ada.getByTestId('integrations');
  const directory = apps.getByTestId('integration-directory');
  const families = directory.getByTestId('directory-family').locator('h5');
  await expect(families).toHaveText(['Google Workspace', 'Microsoft 365', 'More apps']);
  await directory.getByLabel('Search apps').fill('one');
  await expect(families).toHaveText(['Microsoft 365']);
  await expect(directory.getByTestId('directory-app')).toHaveText([/OneDrive/, /OneNote/]);
  await directory.getByLabel('Search apps').fill('');

  // One click, then the built-in Microsoft sign-in in a new tab.
  await directory.getByRole('button', { name: 'Turn on OneDrive' }).click();
  const onedrive = apps.getByTestId('integration').filter({ hasText: 'OneDrive' });
  await expect(onedrive.getByTestId('integration-status')).toHaveText('Not connected');
  const [tab] = await Promise.all([
    ada.context().waitForEvent('page'),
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
  // Nothing to set up: no address, no OAuth app of your own.
  await onedrive.getByRole('button', { name: 'Settings for OneDrive' }).click();
  await expect(onedrive.getByLabel('MCP address of OneDrive')).toHaveCount(0);
  await expect(onedrive.getByText('Bring your own OAuth app')).toHaveCount(0);
  await ada.keyboard.press('Escape');

  // `@one` → OneDrive: My files → a folder → a file, tagged as a chip.
  await ada.getByTestId('sidebar-page-title').filter({ hasText: 'Getting started' }).click();
  const editor = ada.getByTestId('page-editor').first();
  await editor.click();
  await ada.keyboard.press('Control+End');
  await ada.keyboard.press('Enter');
  await ada.keyboard.type('Wiring: @oned');
  await ada
    .getByTestId('mention-menu')
    .getByRole('option', { name: /OneDrive/ })
    .click();
  const picker = ada.getByTestId('smart-picker');
  const trail = picker.getByTestId('smart-picker-trail');
  const items = picker.getByTestId('smart-picker-item');
  await expect(trail).toHaveText(/OneDrive$/);
  await expect(items).toHaveText([/My files/, /Shared with me/], { timeout: 15_000 });
  await ada.keyboard.press('Enter');
  // Folders first.
  await expect(items).toHaveText([/Robots/, /Arm spec\.docx/], { timeout: 15_000 });
  await ada.keyboard.press('ArrowRight');
  await expect(trail).toHaveText(/OneDrive.*My files.*Robots/);
  await expect(items).toHaveText([/Wiring\.xlsx/], { timeout: 15_000 });
  await ada.keyboard.press('Enter');
  await expect(picker).toHaveCount(0);
  const chip = editor.getByTestId('app-chip').last();
  await expect(chip).toHaveText(/Robots › Wiring\.xlsx$/);
  await expect(chip).toHaveAttribute(
    'href',
    'https://contoso-my.sharepoint.com/personal/ada/Documents/Robots/Wiring.xlsx',
  );
});
