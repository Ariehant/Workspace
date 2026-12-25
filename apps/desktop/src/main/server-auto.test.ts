import { describe, expect, it, vi } from 'vitest';
import type { LocalServerInfo, ServerSchedule } from '../shared/ipc';
import {
  DEFAULT_AUTO,
  ServerAutomation,
  parseAuto,
  scheduleStep,
  scheduledOn,
} from './server-auto';
import type { SqliteStore } from '@workspace/storage-local';

/** 2026-12-14 is a Monday. */
const at = (day: number, time: string) => {
  const [h, m] = time.split(':').map(Number);
  return new Date(2026, 11, 13 + day, h, m);
};
const weekdays: ServerSchedule = { on: true, days: [1, 2, 3, 4, 5], from: '09:00', to: '18:00' };

describe('the server’s automatic on and off', () => {
  it('reads settings defensively', () => {
    expect(parseAuto(undefined)).toEqual(DEFAULT_AUTO);
    expect(
      parseAuto({
        withComputer: false,
        startWithApp: 'yes',
        stopOnQuit: true,
        schedule: { on: true, days: [5, 1, 1, 9, -1, 2.5], from: '25:00', to: '07:30' },
      }),
    ).toEqual({
      withComputer: false,
      startWithApp: false,
      stopOnQuit: true,
      schedule: { on: true, days: [1, 5], from: '09:00', to: '07:30' },
    });
  });

  it('is on in the hours of the days listed', () => {
    expect(scheduledOn(weekdays, at(1, '08:59'))).toBe(false);
    expect(scheduledOn(weekdays, at(1, '09:00'))).toBe(true);
    expect(scheduledOn(weekdays, at(1, '17:59'))).toBe(true);
    expect(scheduledOn(weekdays, at(1, '18:00'))).toBe(false);
    // Saturday and Sunday aren't listed.
    expect(scheduledOn(weekdays, at(6, '12:00'))).toBe(false);
    expect(scheduledOn(weekdays, at(0, '12:00'))).toBe(false);
  });

  it('runs past midnight when the window ends before it starts, for the day it starts', () => {
    const nights: ServerSchedule = { on: true, days: [5], from: '22:00', to: '06:00' };
    expect(scheduledOn(nights, at(5, '21:59'))).toBe(false);
    expect(scheduledOn(nights, at(5, '23:30'))).toBe(true);
    // Saturday morning belongs to Friday's window.
    expect(scheduledOn(nights, at(6, '05:59'))).toBe(true);
    expect(scheduledOn(nights, at(6, '06:00'))).toBe(false);
    expect(scheduledOn(nights, at(6, '23:00'))).toBe(false);
    // Friday morning doesn't (Thursday isn't listed).
    expect(scheduledOn(nights, at(5, '01:00'))).toBe(false);
  });

  it('takes the same start and end as the whole day', () => {
    const allDay: ServerSchedule = { on: true, days: [0, 6], from: '00:00', to: '00:00' };
    expect(scheduledOn(allDay, at(6, '03:00'))).toBe(true);
    expect(scheduledOn(allDay, at(1, '03:00'))).toBe(false);
  });

  it('acts only when its answer changes, so a Start or Stop by hand stays until then', () => {
    // The first check (or a new schedule) acts at once.
    expect(scheduleStep(null, weekdays, at(1, '10:00'))).toEqual({ on: true, act: 'start' });
    expect(scheduleStep(null, weekdays, at(1, '20:00'))).toEqual({ on: false, act: 'stop' });
    // Still in the window: nothing (the person may have stopped it by hand).
    expect(scheduleStep(true, weekdays, at(1, '11:00'))).toEqual({ on: true, act: null });
    // The window ends: stop.
    expect(scheduleStep(true, weekdays, at(1, '18:00'))).toEqual({ on: false, act: 'stop' });
    expect(scheduleStep(false, weekdays, at(2, '09:00'))).toEqual({ on: true, act: 'start' });
    // Off: never acts.
    expect(scheduleStep(true, { ...weekdays, on: false }, at(1, '20:00'))).toEqual({
      on: null,
      act: null,
    });
  });
});

describe('starting with the app', () => {
  const stopped: LocalServerInfo = {
    docker: 'ready',
    canInstall: false,
    url: 'http://localhost:3000',
    running: false,
    state: 'stopped',
    detail: null,
  };
  const run = async (startWithApp: boolean, startsWithApp?: boolean) => {
    const settings = new Map<string, unknown>([['server.auto', { ...DEFAULT_AUTO, startWithApp }]]);
    const store = {
      getSetting: (key: string) => settings.get(key),
      setSetting: (key: string, value: unknown) => settings.set(key, value),
    } as unknown as SqliteStore;
    const control = vi.fn(async () => ({ ok: true as const }));
    const automation = new ServerAutomation({
      store,
      server: {
        isSetUp: async () => true,
        check: async () => stopped,
        control,
        setRestartPolicy: async () => ({ ok: { applied: true } }),
        ...(startsWithApp === undefined ? {} : { startsWithApp: async () => startsWithApp }),
      },
    });
    automation.start();
    await vi.waitFor(() => expect(automation.last).not.toBeNull());
    await new Promise((resolve) => setTimeout(resolve, 10));
    automation.stop();
    return control.mock.calls.map((call) => (call as unknown[])[0]);
  };

  it('starts the server when asked to, or when the built-in one should run', async () => {
    expect(await run(false)).toEqual([]);
    expect(await run(true)).toEqual(['start']);
    // The built-in server: "with the computer" (and not stopped by hand) starts it with the app.
    expect(await run(false, true)).toEqual(['start']);
    expect(await run(false, false)).toEqual([]);
  });
});
