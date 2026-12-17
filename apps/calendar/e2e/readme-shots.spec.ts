/**
 * The calendar's screenshots for the READMEs: a Workspace database of a robotics lab's week
 * and a subscribed holidays feed, in the week, month and agenda views, the event panel, the
 * dark theme and the connect dialog. Skipped unless asked for:
 *
 *   README_SHOTS=../../docs/images xvfb-run -a -s "-screen 0 1920x1080x24" \
 *     npx playwright test e2e/readme-shots.spec.ts
 *
 * As root, the server is reached at http://localhost (port 80, forwarded), so the sidebar
 * names it without a port.
 */
import { createServer, type Server } from 'node:net';
import { connect as tcp } from 'node:net';
import { resolve } from 'node:path';
import type { Page } from '@playwright/test';
import { addDays, startOfWeek, today } from '../src/shared/dates';
import { feedWith, startFakeFeeds } from '../test/fake-ics';
import { expect, test } from './helpers';

const out = process.env.README_SHOTS ? resolve(process.env.README_SHOTS) : null;
const week = startOfWeek(today(), 1);
const day = (i: number) => addDays(week, i);
const at = (d: string, time: string) => `${d}T${time}:00.000+00:00`;
const shot = (window: Page, name: string) =>
  window.screenshot({ path: `${out}/calendar-app-${name}.png` });

/** Port 80 on this computer forwarded to `base`'s port, when it can be had; else `base`. */
async function plainAddress(base: string): Promise<{ address: string; close: () => void }> {
  const port = Number(new URL(base).port);
  const server: Server = createServer((socket) => {
    const upstream = tcp(port, '127.0.0.1');
    socket.pipe(upstream).pipe(socket);
    const end = () => {
      socket.destroy();
      upstream.destroy();
    };
    socket.on('error', end);
    upstream.on('error', end);
  });
  const listening = await new Promise<boolean>((done) => {
    server.once('error', () => done(false));
    server.listen(80, '127.0.0.1', () => done(true));
  });
  return listening
    ? { address: 'http://localhost', close: () => server.close() }
    : { address: base, close: () => {} };
}

test('README screenshots', async ({ launch, seed, v1 }) => {
  test.skip(!out, 'README_SHOTS is not set');
  test.setTimeout(300_000);

  const db = await v1.database('Robotics lab');
  const timed: [string, number, string, string][] = [
    ['Standup', 0, '09:30', '10:00'],
    ['Gripper design review', 0, '11:00', '12:30'],
    ['Standup', 1, '09:30', '10:00'],
    ['Servo tuning', 1, '10:00', '12:00'],
    ['Lunch with Priya', 1, '13:00', '14:00'],
    ['Standup', 2, '09:30', '10:00'],
    ['Vision pipeline sprint', 2, '14:00', '17:00'],
    ['Standup', 3, '09:30', '10:00'],
    ['Arm calibration', 3, '11:00', '13:00'],
    ['1:1 with Alex', 3, '15:00', '16:00'],
    ['Standup', 4, '09:30', '10:00'],
    ['Demo to the lab', 4, '16:00', '17:00'],
    ['Conference talk', 16, '10:00', '11:00'],
  ];
  for (const [name, d, start, end] of timed)
    await v1.row(db, name, { start: at(day(d), start), end: at(day(d), end) });
  await v1.row(db, 'Order motors', { start: day(1) });
  await v1.row(db, 'Field test week', { start: day(2), end: day(4) });
  await v1.row(db, 'Paper deadline', { start: day(9) });
  await v1.row(db, 'Lab cleanup', { start: day(12) });

  const feeds = await startFakeFeeds();
  const server = await plainAddress(seed.base);
  try {
    feeds.feeds.set(
      '/holidays.ics',
      feedWith(
        [
          { uid: 'h1', summary: 'Founders Day', start: day(0) },
          {
            uid: 'h2',
            summary: 'Team offsite',
            start: `${day(10)}T10:00`,
            end: `${day(10)}T16:00`,
          },
          { uid: 'h3', summary: 'New Year', start: day(18) },
        ],
        'Holidays',
      ),
    );
    const { app, window } = await launch({ TZ: 'UTC' });
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.setSize(1440, 900));
    await window.emulateMedia({ colorScheme: 'light' });

    // Connect Workspace: the database, then how it shows.
    await window.getByRole('main').getByRole('button', { name: 'Connect Workspace' }).click();
    const dialog = window.getByRole('dialog', { name: 'Connect Workspace' });
    await dialog.getByLabel('Server address').fill(server.address);
    await dialog.getByLabel('Integration token').fill(seed.integration.token);
    await dialog.getByRole('button', { name: 'Connect' }).click();
    await dialog.getByRole('checkbox', { name: 'Robotics lab' }).check();
    await dialog.getByRole('button', { name: 'Next' }).click();
    await expect(dialog.getByLabel('Date property')).toHaveValue(/.+/);
    await shot(window, 'connect');
    await dialog.getByRole('button', { name: 'Add calendar' }).click();
    await expect(dialog).toBeHidden();

    // A holidays feed beside it.
    await window
      .getByRole('navigation', { name: 'Sidebar' })
      .getByRole('button', { name: 'Subscribe to a calendar' })
      .click();
    const subscribe = window.getByRole('dialog', { name: 'Subscribe to a calendar' });
    await subscribe.getByLabel('Calendar address').fill(`${feeds.origin}/holidays.ics`);
    await subscribe.getByRole('button', { name: 'Subscribe' }).click();
    await expect(subscribe).toBeHidden();

    const grid = window.getByRole('region', { name: 'Calendar' });
    await expect(grid.getByRole('button', { name: /^Arm calibration/ })).toBeVisible({
      timeout: 30_000,
    });
    await expect(grid.getByRole('button', { name: 'Founders Day, all day' })).toBeVisible();
    const workingHours = () =>
      window.getByTestId('time-grid').evaluate((el) => (el.scrollTop = 8.5 * 48));
    await workingHours();
    await shot(window, 'week');

    await grid.getByRole('button', { name: /^Arm calibration/ }).click();
    await expect(window.getByRole('complementary', { name: 'Event' })).toBeVisible();
    await shot(window, 'event');
    await window.keyboard.press('Escape');
    await expect(window.getByRole('complementary', { name: 'Event' })).toBeHidden();

    await window.keyboard.press('m');
    await expect(window.getByRole('button', { name: 'View: Month' })).toBeVisible();
    await shot(window, 'month');
    await window.keyboard.press('a');
    await expect(window.getByRole('button', { name: 'View: Agenda' })).toBeVisible();
    await shot(window, 'agenda');

    await window.keyboard.press('w');
    await window.emulateMedia({ colorScheme: 'dark' });
    await expect(window.getByRole('button', { name: 'View: Week' })).toBeVisible();
    await workingHours();
    await shot(window, 'dark');
  } finally {
    server.close();
    await feeds.close();
  }
});
