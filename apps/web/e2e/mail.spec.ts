/**
 * Mail in the Inbox, in the browser: Ada turns on Gmail and Outlook in Integrations with her
 * lab's OAuth clients, connects two Gmail accounts and one Outlook account there, then reads
 * them together and one at a time in the Inbox, replies, archives and writes a new message.
 * "Add account" in the Inbox takes her back to Integrations, where accounts are managed. Google
 * and Microsoft are a fake (`@workspace/mail/testing`) the server is pointed at.
 */
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import { startFakeMail, type FakeMail } from '@workspace/mail/testing';
import { startServer, type TestServer } from './server';

/** Set WORKSPACE_SHOTS=<dir> to save screenshots. */
const shotsDir = process.env.WORKSPACE_SHOTS;
let server: TestServer;
let fake: FakeMail;

async function shot(page: Page, name: string) {
  if (!shotsDir) return;
  mkdirSync(shotsDir, { recursive: true });
  await page.waitForTimeout(300);
  await page.screenshot({ path: join(shotsDir, `${name}.png`) });
}

const LAB = 'ada.lab@gmail.com';
const HOME = 'ada.home@gmail.com';
const WORK = 'ada@outlook.com';
const person = (name: string, email: string) => ({ name, email });

test.beforeAll(async () => {
  test.setTimeout(120_000);
  fake = await startFakeMail();
  fake.addAccount({
    provider: 'gmail',
    email: LAB,
    name: 'Ada Lab',
    threads: [
      {
        id: 'g1',
        subject: 'Gripper quote',
        inbox: true,
        messages: [
          {
            id: 'g1a',
            from: person('Vik', 'vik@parts.io'),
            to: [person('Ada Lab', LAB)],
            cc: [person('Bo', 'bo@lab.io')],
            date: '2026-12-01T09:00:00Z',
            text: 'Quote attached.',
            html: '<p>The quote is <b>attached</b>. <a href="https://parts.io/q/7">View it</a></p>',
            unread: true,
          },
        ],
      },
    ],
  });
  fake.addAccount({
    provider: 'gmail',
    email: HOME,
    name: 'Ada',
    threads: [
      {
        id: 'h1',
        subject: 'Dinner Friday?',
        inbox: true,
        messages: [
          {
            id: 'h1a',
            from: person('Sam', 'sam@example.com'),
            to: [person('Ada', HOME)],
            date: '2026-12-03T18:00:00Z',
            text: 'Are you free on Friday?',
          },
        ],
      },
    ],
  });
  fake.addAccount({
    provider: 'outlook',
    email: WORK,
    name: 'Ada Work',
    threads: [
      {
        id: 'o1',
        subject: 'Servo test results',
        inbox: true,
        messages: [
          {
            id: 'o1a',
            from: person('Kim', 'kim@robots.io'),
            to: [person('Ada Work', WORK)],
            date: '2026-12-02T12:00:00Z',
            text: 'Torque is within spec.',
            unread: true,
          },
        ],
      },
    ],
  });
  server = await startServer({
    SIGNUP: 'open',
    PLUGIN_ALLOW_PRIVATE: 'true',
    PLUGIN_ALLOW_HTTP: 'true',
    ...fake.urls,
  });
});
test.afterAll(async () => {
  await server?.stop();
  await fake?.close();
});

/** Turns on a mail app from the directory, with the lab's own OAuth client. */
async function turnOn(page: Page, name: string) {
  const apps = page.getByTestId('integrations');
  await apps.getByRole('tab', { name: 'Browse' }).click();
  await apps
    .getByTestId('integration-directory')
    .getByRole('button', { name: `Turn on ${name}`, exact: true })
    .click();
  const form = apps.getByTestId('turn-on-app');
  await expect(form).toContainText('/api/mail/oauth/callback');
  await form.getByLabel('Client ID').fill(`${name.toLowerCase()}-client`);
  await form.getByLabel('Client secret').fill('shh');
  await form.getByRole('button', { name: 'Turn on' }).click();
  const item = apps.getByTestId('integration').filter({ hasText: name });
  await expect(item.getByTestId('integration-status')).toHaveText('Not connected');
  return item;
}

/** Connects an account: the provider's sign-in in a new tab, then back here. */
async function connect(page: Page, button: string, email: string) {
  const [tab] = await Promise.all([
    page.context().waitForEvent('page'),
    page.getByTestId('integrations').getByRole('button', { name: button }).click(),
  ]);
  await expect(tab.getByRole('heading', { name: `Connected ${email}` })).toBeVisible({
    timeout: 15_000,
  });
  await tab.close();
  await page.bringToFront();
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
}

test('mail accounts are connected in Integrations and read in the Inbox', async ({ page: ada }) => {
  test.setTimeout(150_000);
  await ada.goto(server.base);
  await ada.getByLabel('Name').fill('Ada');
  await ada.getByLabel('Email').fill('ada@lab.io');
  await ada.getByLabel('Password').fill('correct horse battery');
  await ada.getByRole('button', { name: 'Create account' }).click();
  await ada.getByPlaceholder('New workspace name').fill('Robotics lab');
  await ada.getByRole('button', { name: 'Create' }).click();
  await expect(ada.getByTestId('sidebar-page-title')).toHaveText(['Getting started']);

  // Before any account: the Inbox's Mail tab points to Integrations.
  await ada.getByTestId('inbox-button').click();
  await ada.getByTestId('inbox-mail').click();
  const inbox = ada.getByTestId('inbox');
  await expect(inbox.getByTestId('mail-empty')).toContainText('Settings → Integrations');
  await inbox.getByRole('button', { name: 'Connect an account' }).click();
  await expect(ada.getByTestId('integrations-panel')).toBeVisible();

  // Integrations: Gmail and Outlook turned on, two Gmail accounts and one Outlook connected.
  const gmail = await turnOn(ada, 'Gmail');
  const outlook = await turnOn(ada, 'Outlook');
  fake.signInAs('gmail', LAB);
  await connect(ada, 'Connect Gmail', LAB);
  await expect(gmail.getByTestId('integration-status')).toHaveText('Connected', {
    timeout: 15_000,
  });
  await expect(gmail).toContainText('1 account');
  fake.signInAs('gmail', HOME);
  await connect(ada, 'Add another Gmail account', HOME);
  await expect(gmail.getByTestId('mail-account')).toHaveText(
    [new RegExp(`^${LAB}`), new RegExp(`^${HOME}`)],
    {
      timeout: 15_000,
    },
  );
  await expect(gmail).toContainText('2 accounts');
  fake.signInAs('outlook', WORK);
  await connect(ada, 'Connect Outlook', WORK);
  await expect(outlook.getByTestId('mail-account')).toHaveText([new RegExp(`^${WORK}`)], {
    timeout: 15_000,
  });
  await shot(ada, 'mail-accounts');
  await ada.keyboard.press('Escape');

  // The Inbox popover: every account's latest mail, each marked with its account.
  await ada.getByTestId('inbox-button').click();
  await ada.getByTestId('inbox-mail').click();
  const peek = inbox.getByTestId('mail-peek');
  await expect(peek.getByTestId('mail-thread')).toHaveCount(3, { timeout: 15_000 });
  await expect(peek.getByTestId('mail-thread').first()).toContainText('Dinner Friday?');
  await expect(
    peek.getByTestId('mail-thread').first().getByTestId('mail-account-mark'),
  ).toHaveCount(1);
  // One account at a time.
  await inbox.getByRole('tab', { name: WORK }).click();
  await expect(peek.getByTestId('mail-thread')).toHaveText([/Servo test results/]);
  await inbox.getByRole('tab', { name: 'All' }).click();
  await expect(peek.getByTestId('mail-thread')).toHaveCount(3);
  await shot(ada, 'mail-inbox');

  // Opening one goes to Mail, with the conversation open.
  await peek.getByTestId('mail-thread').filter({ hasText: 'Gripper quote' }).click();
  const mail = ada.getByTestId('mail');
  const reader = mail.getByTestId('mail-reader');
  await expect(reader.getByTestId('mail-subject')).toHaveText('Gripper quote');
  // HTML mail, sandboxed in a frame.
  await expect(
    reader.getByTestId('mail-html').contentFrame().getByRole('link', { name: 'View it' }),
  ).toHaveAttribute('target', '_blank');
  await expect(
    mail.getByTestId('mail-account-tab').filter({ hasText: 'All inboxes' }),
  ).toHaveAttribute('aria-current', 'true');
  await expect(mail.getByTestId('mail-thread')).toHaveText([
    /Dinner Friday\?/,
    /Servo test results/,
    /Gripper quote/,
  ]);
  // Read once opened.
  await expect(
    mail.getByTestId('mail-thread').filter({ hasText: 'Gripper quote' }),
  ).toHaveAttribute('data-unread', 'false');

  await shot(ada, 'mail');

  // Reply to all, from the account the mail came to.
  await reader.getByRole('button', { name: 'Reply to all' }).click();
  await expect(reader).toContainText(`Reply to everyone from ${LAB}`);
  await reader.getByLabel('Your reply').fill('Thanks, ordering two.');
  await reader.getByRole('button', { name: 'Send' }).click();
  await expect(reader.getByTestId('mail-message')).toHaveCount(2, { timeout: 15_000 });
  const reply = fake.accounts.get(LAB)!.sent.at(-1)!;
  expect(reply).toMatchObject({ threadId: 'g1', text: expect.stringContaining('ordering two') });
  expect(reply.to).toContain('vik@parts.io');
  expect(reply.cc).toContain('bo@lab.io');

  // One account: the Outlook inbox alone; archive its conversation.
  await mail.getByTestId('mail-account-tab').filter({ hasText: WORK }).click();
  await expect(mail.getByTestId('mail-thread')).toHaveText([/Servo test results/]);
  await mail.getByTestId('mail-thread').click();
  await expect(reader.getByTestId('mail-subject')).toHaveText('Servo test results');
  await reader.getByRole('button', { name: 'Archive' }).click();
  await expect(mail.getByTestId('mail-none')).toHaveText('No mail in this inbox');
  expect(fake.accounts.get(WORK)!.threads[0]!.inbox).toBe(false);

  // Search across all inboxes.
  await mail.getByTestId('mail-account-tab').filter({ hasText: 'All inboxes' }).click();
  await mail.getByLabel('Search mail').fill('Dinner');
  await mail.getByLabel('Search mail').press('Enter');
  await expect(mail.getByTestId('mail-thread')).toHaveText([/Dinner Friday\?/]);
  await mail.getByLabel('Search mail').fill('');

  // A new message, from the home account.
  await mail.getByRole('button', { name: 'New message' }).click();
  const compose = mail.getByTestId('mail-compose');
  await compose.getByLabel('From').selectOption({ label: `${HOME} (Gmail)` });
  await compose.getByLabel('To').fill('Sam <sam@example.com>');
  await compose.getByLabel('Subject').fill('Friday works');
  await compose.getByLabel('Message').fill('See you at 8.');
  await compose.getByRole('button', { name: 'Send' }).click();
  await expect(compose).toHaveCount(0, { timeout: 15_000 });
  expect(fake.accounts.get(HOME)!.sent.at(-1)).toMatchObject({
    threadId: null,
    to: ['sam@example.com'],
    subject: 'Friday works',
  });

  // Accounts aren't added here: "Add account" opens Integrations.
  await mail.getByTestId('mail-add-account').click();
  await expect(ada.getByTestId('integrations-panel')).toBeVisible();
  // Disconnecting one there takes it out of the Inbox.
  await gmail.getByRole('button', { name: `Disconnect ${HOME}` }).click();
  await expect(gmail.getByTestId('mail-account')).toHaveText([new RegExp(`^${LAB}`)]);
  await ada.keyboard.press('Escape');
  await ada.evaluate(() => window.dispatchEvent(new Event('focus')));
  await expect(mail.getByTestId('mail-account-tab')).toHaveText(
    ['All inboxes', new RegExp(`${LAB}$`), new RegExp(`${WORK}$`)],
    {
      timeout: 15_000,
    },
  );
});
