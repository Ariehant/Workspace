/**
 * Phase 6 M4: automations on a desktop whose workspace isn't synced. The main process
 * runs them: a page added fills in a date, notifies, and sends a signed webhook; a
 * scheduled one runs at its time, and once at the next start when it was missed while
 * the app was closed. A button's webhook and notification steps go from here too.
 * Webhooks go only to addresses allowed here: the receiver is plain http on this computer,
 * so saving asks about it first; a button whose address came with its page asks when
 * pressed, and sends nothing unless allowed.
 */
import { createHmac } from 'node:crypto';
import { createServer, type IncomingMessage } from 'node:http';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import type { ElectronApplication, Page } from '@playwright/test';
import { addProperty, addRow, cell, header, newDatabase, table, titles } from './db';
import { expect, launchApp, settle, test, type Launched } from './helpers';

test.describe.configure({ mode: 'serial' });

const shotsDir = process.env.WORKSPACE_SHOTS;
const DAY = 24 * 3600_000;
/** Look at changes soon after they're made (not the usual 3 s). */
const ENV = { WORKSPACE_AUTOMATION_DELAY_MS: '200' };

let root: string;
let me: Launched;
const received: { body: string; headers: IncomingMessage['headers'] }[] = [];
const receiver = createServer((req, res) => {
  let body = '';
  req.on('data', (c: Buffer) => (body += c.toString()));
  req.on('end', () => {
    received.push({ body, headers: req.headers });
    res.end('ok');
  });
});
let hookUrl = '';

test.beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'workspace-local-automations-'));
  await new Promise<void>((r) => receiver.listen(0, '127.0.0.1', r));
  hookUrl = `http://127.0.0.1:${(receiver.address() as AddressInfo).port}/hook`;
  if (shotsDir) mkdirSync(shotsDir, { recursive: true });
});

test.afterAll(async () => {
  await me?.app.close().catch(() => {});
  await new Promise((r) => receiver.close(r));
  if (root) rmSync(root, { recursive: true, force: true });
});

async function shot(window: Page, name: string) {
  if (!shotsDir) return;
  await window.waitForTimeout(250);
  await window.screenshot({ path: join(shotsDir, `${name}.png`) });
}

const notifications = (app: ElectronApplication) =>
  app.evaluate(
    () =>
      ((globalThis as { __notifications?: { title: string; body: string }[] }).__notifications ??
        []) as { title: string; body: string }[],
  );

/** The app's own dialogs answered: `answer` gives the button index; the asks are kept. */
const asked: { message: string; detail: string }[] = [];
async function answerDialogs(app: ElectronApplication, answer: number) {
  await app.evaluate(({ dialog }, answer) => {
    const g = globalThis as { __asked?: unknown[] };
    g.__asked = [];
    dialog.showMessageBox = (async (...args: unknown[]) => {
      const options = args.at(-1) as { message: string; detail: string };
      g.__asked!.push({ message: options.message, detail: options.detail });
      return { response: answer, checkboxChecked: false };
    }) as never;
  }, answer);
}
const askedSoFar = async (app: ElectronApplication) => {
  asked.splice(
    0,
    asked.length,
    ...(await app.evaluate(
      () => ((globalThis as { __asked?: unknown[] }).__asked ?? []) as typeof asked,
    )),
  );
  return asked;
};

const sign = (secret: string, body: string) =>
  `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`;

test('a page added: the desktop logs it, tells me, and sends a signed webhook', async () => {
  me = await launchApp(join(root, 'me'), ENV);
  await me.app.evaluate(({ BrowserWindow }) =>
    BrowserWindow.getAllWindows()[0]?.setSize(1280, 860),
  );
  const W = me.window;
  await newDatabase(W, 'Chores');
  await addProperty(W, 'Date', 'Logged');

  // Offered without a server: this device runs them.
  await W.getByTestId('automations-button').click();
  const automations = W.getByTestId('automations-dialog');
  await automations.getByRole('button', { name: 'New automation' }).click();
  const editor = automations.getByTestId('automation-editor');
  await editor.getByLabel('Automation name').fill('Log chores');
  await editor.getByLabel('Add an action').selectOption('setProperties');
  await editor.getByLabel('Set a property').selectOption({ label: 'Logged' });
  await editor.getByLabel('Add an action').selectOption('notify');
  await editor.getByTestId('automation-action').nth(1).getByRole('checkbox').first().check();
  await editor.getByLabel('Message').fill('A chore was added');
  await editor.getByLabel('Add an action').selectOption('webhook');
  await editor.getByLabel('Webhook URL').fill(hookUrl);
  await editor.getByRole('button', { name: 'Show signing secret' }).click();
  const secret = (await editor.getByTestId('webhook-secret').textContent())!;
  expect(secret).toMatch(/^whsec_/);
  await shot(W, 'local-automations-1-editor');
  // Plain http on this computer: saying no leaves it unsaved, with why.
  await answerDialogs(me.app, 0);
  await editor.getByTestId('automation-save').click();
  await expect(editor.getByTestId('automation-save-error')).toContainText('Not allowed');
  const port = new URL(hookUrl).port;
  expect((await askedSoFar(me.app)).map((a) => a.message)).toEqual([
    `Send webhooks to http://127.0.0.1:${port}?`,
  ]);
  expect(asked[0]!.detail).toContain('plain http');
  await answerDialogs(me.app, 1);
  await editor.getByTestId('automation-save').click();
  await expect(automations.getByTestId('automation-row')).toContainText('When a page is added');
  await W.keyboard.press('Escape');

  await addRow(W, 'Oil the hinges');
  const logged = await cell(W, 'Oil the hinges', 'Logged');
  await expect(logged).toContainText(String(new Date().getDate()), { timeout: 10_000 });
  await expect
    .poll(async () => (await notifications(me.app)).map((n) => `${n.title}: ${n.body}`))
    .toContain('Automation: Log chores: A chore was added');
  await expect.poll(() => received.length, { timeout: 10_000 }).toBe(1);
  const { body, headers } = received[0]!;
  expect(JSON.parse(body)).toMatchObject({
    source: { type: 'automation' },
    data: { title: 'Oil the hinges' },
  });
  expect(headers['x-notion-signature']).toBe(sign(secret, body));

  // Its run is in the log.
  await W.getByTestId('automations-button').click();
  await automations.getByRole('button', { name: /^Log chores/ }).click();
  await expect(editor.getByTestId('automation-runs')).toContainText('Done');
  await shot(W, 'local-automations-2-runs');
  await W.keyboard.press('Escape');
});

test('a schedule runs at its time, and once at the next start when it was missed', async () => {
  const W = me.window;
  await W.getByTestId('automations-button').click();
  const automations = W.getByTestId('automations-dialog');
  await automations.getByRole('button', { name: 'New automation' }).click();
  const editor = automations.getByTestId('automation-editor');
  await editor.getByLabel('Automation name').fill('Daily review');
  await editor.getByLabel('Trigger').selectOption('schedule');
  await editor.getByLabel('Every').selectOption('day');
  await editor.getByLabel('Time').fill('09:00');
  await editor.getByLabel('Add an action').selectOption('addPage');
  await editor.getByLabel('Page title').fill('Review the day');
  await editor.getByTestId('automation-save').click();
  await expect(automations.getByTestId('automation-row').nth(1)).toContainText(
    'Every day at 09:00',
  );
  await W.keyboard.press('Escape');
  // The new schedule counts from now; a day later, it's due.
  await W.waitForTimeout(800);
  await me.app.evaluate((_electron, day) => {
    const g = globalThis as { __automationClockOffset?: number; __automationsTick?: () => void };
    g.__automationClockOffset = day;
    g.__automationsTick?.();
  }, DAY + 60_000);
  await expect(titles(W).filter({ hasText: 'Review the day' })).toHaveCount(1, {
    timeout: 10_000,
  });

  // Closed for three days: one run at the next start (not three).
  await me.app.close();
  me = await launchApp(join(root, 'me'), {
    ...ENV,
    WORKSPACE_AUTOMATION_CLOCK_OFFSET_MS: String(4 * DAY),
  });
  await me.window.getByTestId('sidebar-page-title').filter({ hasText: 'Chores' }).click();
  await expect(titles(me.window).filter({ hasText: 'Review the day' })).toHaveCount(2, {
    timeout: 10_000,
  });
  await me.window.waitForTimeout(1000);
  await expect(titles(me.window).filter({ hasText: 'Review the day' })).toHaveCount(2);
  await shot(me.window, 'local-automations-3-scheduled');
});

test('a repeating template adds a page from itself, with its content, on its days', async () => {
  const W = me.window;
  const db = W.getByTestId('database-view').first();
  const templates = W.getByTestId('templates-menu');
  const peek = W.getByTestId('row-peek');
  await db.getByRole('button', { name: 'Choose a template' }).click();
  await templates.getByRole('button', { name: 'New template' }).click();
  await peek.getByLabel('Page title').fill('Weekly review');
  await peek.getByTestId('page-editor').click();
  await W.keyboard.type('Agenda: wins, blockers, next week');
  await peek.getByRole('button', { name: 'Close' }).click();

  // Repeat it every day at 09:00 (every weekday shown as on).
  await db.getByRole('button', { name: 'Choose a template' }).click();
  await templates.getByRole('button', { name: 'Weekly review options' }).click();
  await W.getByTestId('template-options')
    .getByRole('menuitem', { name: /Repeat/ })
    .click();
  const dialog = W.getByTestId('repeat-dialog');
  await dialog.getByLabel('Every').selectOption('week');
  for (const day of ['Sunday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday']) {
    await dialog.getByRole('button', { name: day, exact: true }).click();
  }
  await expect(dialog).toContainText(
    'Every week on Sundays, Mondays, Tuesdays, Wednesdays, Thursdays, Fridays and Saturdays',
  );
  await dialog.getByLabel('Time').fill('09:00');
  await dialog.getByTestId('repeat-save').click();
  await expect(dialog).toHaveCount(0);

  // A day later: one page from it, with its content.
  await W.waitForTimeout(800);
  await me.app.evaluate(
    (_electron, offset) => {
      const g = globalThis as { __automationClockOffset?: number; __automationsTick?: () => void };
      g.__automationClockOffset = offset;
      g.__automationsTick?.();
    },
    5 * DAY + 60_000,
  );
  await expect(titles(W).filter({ hasText: 'Weekly review' })).toHaveCount(1, { timeout: 10_000 });
  await titles(W).filter({ hasText: 'Weekly review' }).hover();
  await W.getByTestId('table-view').getByRole('button', { name: 'Open', exact: true }).click();
  await expect(peek.getByTestId('page-editor')).toContainText('Agenda: wins, blockers', {
    timeout: 10_000,
  });
  await peek.getByRole('button', { name: 'Close' }).click();
});

test('a button sends a signed webhook and a notification from the desktop', async () => {
  const W = me.window;
  await W.getByRole('button', { name: 'New page', exact: true }).click();
  await W.getByLabel('Page title').fill('Robot log');
  await W.getByLabel('Page title').press('Enter');
  // Typing goes to the page only once its editor has the focus.
  await expect(W.getByTestId('page-editor').first()).toBeFocused();
  await W.keyboard.type('/button');
  await expect(W.getByTestId('slash-menu').getByRole('option').first()).toBeVisible();
  await W.keyboard.press('Enter');
  const dialog = W.getByTestId('button-editor');
  await dialog.getByLabel('Button label').fill('Ping the lab');
  await dialog.getByRole('button', { name: 'Add a step' }).click();
  await W.getByTestId('add-step-menu').getByRole('menuitem', { name: 'Send webhook' }).click();
  await dialog.getByLabel('Webhook URL').fill(hookUrl);
  await dialog.getByRole('button', { name: 'Add a step' }).click();
  await W.getByTestId('add-step-menu').getByRole('menuitem', { name: 'Send notification' }).click();
  await dialog.getByTestId('button-step').nth(1).getByRole('checkbox').first().check();
  await dialog.getByLabel('Notification message').fill('Someone pinged the lab');
  await shot(W, 'local-automations-4-button');
  await dialog.getByRole('button', { name: 'Done', exact: true }).click();
  await expect(dialog).toHaveCount(0);
  await settle(W);

  const before = received.length;
  await W.getByTestId('button-block').getByRole('button', { name: 'Ping the lab' }).click();
  await expect.poll(() => received.length, { timeout: 10_000 }).toBe(before + 1);
  const { body, headers } = received.at(-1)!;
  expect(JSON.parse(body)).toMatchObject({
    source: { type: 'button' },
    data: { title: 'Robot log' },
  });
  const secret = await W.evaluate(() => window.workspace.automations.buttonSecret());
  expect(headers['x-notion-signature']).toBe(sign(secret, body));
  await expect
    .poll(async () => (await notifications(me.app)).map((n) => `${n.title}: ${n.body}`))
    .toContain('Button: Ping the lab: Someone pinged the lab');
  // Its address was allowed when it was saved: nothing was asked.
  expect(await askedSoFar(me.app)).toEqual([]);
});

test("a button whose address came with its page asks when pressed; no means nothing's sent", async () => {
  const W = me.window;
  const imported = `${hookUrl}/imported`;
  const press = () =>
    W.evaluate(
      (url) =>
        window.workspace.automations.buttonWebhook({
          url,
          headers: {},
          body: { source: { type: 'button' }, data: { title: 'Plans' } },
          label: 'Sync plans',
        }),
      imported,
    );
  await answerDialogs(me.app, 0);
  const before = received.length;
  await press();
  await expect.poll(async () => (await askedSoFar(me.app)).length).toBe(1);
  expect(asked[0]!.message).toBe(
    `“Sync plans” sends this page to 127.0.0.1:${new URL(hookUrl).port}`,
  );
  expect(asked[0]!.detail).toContain('came with the page');
  await W.waitForTimeout(500);
  expect(received.length).toBe(before);
  expect(
    await W.evaluate((url) => window.workspace.automations.webhooksAllowed([url]), imported),
  ).toEqual([false]);

  await answerDialogs(me.app, 1);
  await press();
  await expect.poll(() => received.length, { timeout: 10_000 }).toBe(before + 1);
  // Allowed now: pressed again, it isn't asked about.
  await answerDialogs(me.app, 0);
  await press();
  await expect.poll(() => received.length, { timeout: 10_000 }).toBe(before + 2);
  expect(await askedSoFar(me.app)).toEqual([]);
});

test('a button pressed edits the linked pages in another database, a formula for a value', async () => {
  const W = me.window;
  await newDatabase(W, 'Projects');
  await addProperty(W, 'Text', 'Note');
  await addProperty(W, 'Checkbox', 'Started');
  await addRow(W, 'Arm');
  await addRow(W, 'Base');

  await newDatabase(W, 'Parts');
  await addProperty(W, 'Number', 'Qty');
  await addRow(W, 'Servo');
  await (await cell(W, 'Servo', 'Qty')).click();
  await W.keyboard.type('4');
  await W.keyboard.press('Enter');
  await W.keyboard.press('Escape');
  await table(W).getByRole('button', { name: 'Add a property' }).click();
  await W.getByTestId('add-property-menu')
    .getByRole('menuitem', { name: 'Relation', exact: true })
    .click();
  const setup = W.getByTestId('relation-setup');
  await setup.getByLabel('Related to').selectOption({ label: 'Projects' });
  await setup.getByRole('button', { name: 'Add relation' }).click();
  await expect(header(W, 'Projects')).toBeVisible();
  await (await cell(W, 'Servo', 'Projects')).click();
  await W.getByTestId('relation-editor').getByRole('option', { name: 'Arm' }).click();
  await W.keyboard.press('Escape');
  // A button with no steps of its own: an automation starts on it.
  await table(W).getByRole('button', { name: 'Add a property' }).click();
  await W.getByTestId('add-property-menu')
    .getByRole('menuitem', { name: 'Button', exact: true })
    .click();
  const button = W.getByTestId('button-editor');
  await button.getByLabel('Button label').fill('Order');
  await button.getByRole('button', { name: 'Done', exact: true }).click();
  await expect(button).toHaveCount(0);

  await W.getByTestId('automations-button').click();
  const automations = W.getByTestId('automations-dialog');
  await automations.getByRole('button', { name: 'New automation' }).click();
  const editor = automations.getByTestId('automation-editor');
  await editor.getByLabel('Automation name').fill('Order parts');
  await editor.getByLabel('Trigger').selectOption('buttonPressed');
  await expect(editor.getByLabel('Button')).toHaveValue(/.+/);
  await editor.getByLabel('Add an action').selectOption('editRelated');
  await expect(editor.getByLabel('Pages in')).toHaveText('the pages in Projects');
  await editor.getByLabel('Set a property').selectOption({ label: 'Note' });
  await editor.getByRole('button', { name: 'Set Note with a formula' }).click();
  const formula = editor.getByLabel('Note formula');
  // Checked as it's typed, against this database's properties.
  await formula.fill('prop("Nope")');
  await expect(editor.getByRole('alert')).toContainText('Nope');
  await formula.fill('prop("Name") + " ×" + prop("Qty")');
  await expect(editor.getByRole('alert')).toHaveCount(0);
  await formula.blur();
  await editor.getByLabel('Set a property').selectOption({ label: 'Started' });
  await editor.getByLabel('Started value').check();
  await shot(W, 'local-automations-5-related');
  await editor.getByTestId('automation-save').click();
  await expect(automations.getByTestId('automation-row')).toContainText('When Button is pressed');
  await W.keyboard.press('Escape');

  await (await cell(W, 'Servo', 'Button')).getByRole('button', { name: 'Order' }).click();
  await W.getByTestId('sidebar-page-title').filter({ hasText: 'Projects' }).click();
  await expect(await cell(W, 'Arm', 'Note')).toHaveText('Servo ×4', { timeout: 10_000 });
  await expect((await cell(W, 'Arm', 'Started')).getByRole('checkbox')).toHaveAttribute(
    'aria-checked',
    'true',
  );
  // Only the linked page.
  await expect(await cell(W, 'Base', 'Note')).toHaveText('');
});
