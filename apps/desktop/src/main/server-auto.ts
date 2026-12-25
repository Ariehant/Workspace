/**
 * The server on this computer, on and off by itself (Settings → Sync → Server):
 *
 * - **With the computer:** Docker's restart policy (`LocalServer.setRestartPolicy`); the
 *   built-in server starts when the app opens, and the app opens at login.
 * - **When the app opens / quits:** started at launch, stopped on a real quit (closing to the
 *   tray isn't quitting).
 * - **On a schedule:** on in the given hours of the given days, off outside them. Checked
 *   every minute while the app (or its tray) runs, and on waking from sleep.
 *
 * A Start or Stop by hand wins until the schedule next changes: the schedule acts only when
 * its own answer changes (or when it's turned on or edited), never to undo a manual choice.
 */
import type { SqliteStore } from '@workspace/storage-local';
import type { LocalServerInfo, Result, ServerAuto, ServerSchedule } from '../shared/ipc';
import type { LocalServer } from './server-setup';

export const SERVER_AUTO = 'server.auto';

export const DEFAULT_AUTO: ServerAuto = {
  withComputer: true,
  startWithApp: false,
  stopOnQuit: false,
  schedule: { on: false, days: [1, 2, 3, 4, 5], from: '09:00', to: '18:00' },
};

const TIME = /^([01]\d|2[0-3]):[0-5]\d$/;

/** A stored or sent value as settings, anything unknown left at its default. */
export function parseAuto(value: unknown): ServerAuto {
  const v = (value ?? {}) as Partial<Record<keyof ServerAuto, unknown>>;
  const s = (v.schedule ?? {}) as Partial<Record<keyof ServerSchedule, unknown>>;
  const bool = (x: unknown, fallback: boolean) => (typeof x === 'boolean' ? x : fallback);
  const days = Array.isArray(s.days)
    ? [
        ...new Set(s.days.filter((d): d is number => Number.isInteger(d) && d >= 0 && d <= 6)),
      ].sort()
    : DEFAULT_AUTO.schedule.days;
  return {
    withComputer: bool(v.withComputer, DEFAULT_AUTO.withComputer),
    startWithApp: bool(v.startWithApp, DEFAULT_AUTO.startWithApp),
    stopOnQuit: bool(v.stopOnQuit, DEFAULT_AUTO.stopOnQuit),
    schedule: {
      on: bool(s.on, false),
      days,
      from: typeof s.from === 'string' && TIME.test(s.from) ? s.from : DEFAULT_AUTO.schedule.from,
      to: typeof s.to === 'string' && TIME.test(s.to) ? s.to : DEFAULT_AUTO.schedule.to,
    },
  };
}

const minutesOf = (time: string) => Number(time.slice(0, 2)) * 60 + Number(time.slice(3, 5));

/**
 * Whether the schedule wants the server on at `now` (local time). A window that ends before it
 * starts (22:00 to 06:00) runs past midnight, and counts for the day it starts. A window that
 * starts and ends at the same minute is the whole day.
 */
export function scheduledOn(schedule: ServerSchedule, now: Date): boolean {
  const from = minutesOf(schedule.from);
  const to = minutesOf(schedule.to);
  const minute = now.getHours() * 60 + now.getMinutes();
  const today = now.getDay();
  const yesterday = (today + 6) % 7;
  if (from === to) return schedule.days.includes(today);
  if (from < to) return schedule.days.includes(today) && minute >= from && minute < to;
  return (
    (schedule.days.includes(today) && minute >= from) ||
    (schedule.days.includes(yesterday) && minute < to)
  );
}

/**
 * One check of the schedule: what it wants now, and what to do about it. It acts only when its
 * answer differs from the last check's (`previous`; null: the first check, or just changed), so
 * a Start or Stop by hand stays until the next change.
 */
export function scheduleStep(
  previous: boolean | null,
  schedule: ServerSchedule,
  now: Date,
): { on: boolean | null; act: 'start' | 'stop' | null } {
  if (!schedule.on) return { on: null, act: null };
  const on = scheduledOn(schedule, now);
  if (on === previous) return { on, act: null };
  return { on, act: on ? 'start' : 'stop' };
}

export interface ServerAutomationDeps {
  store: SqliteStore;
  server: Pick<LocalServer, 'isSetUp' | 'check' | 'control' | 'setRestartPolicy'> & {
    /** The built-in server: whether it starts when the app opens ("with the computer"). */
    startsWithApp?(): Promise<boolean>;
  };
  /** The status changed (the tray shows it). */
  onStatus?(info: LocalServerInfo): void;
  now?(): Date;
}

export class ServerAutomation {
  private timer: ReturnType<typeof setInterval> | null = null;
  /** What the schedule wanted at the last check (null: not checked since it changed). */
  private scheduled: boolean | null = null;
  private ticking: Promise<void> | null = null;
  /** The server's status at the last check (null: not set up, or not checked yet). */
  last: LocalServerInfo | null = null;

  constructor(private readonly deps: ServerAutomationDeps) {}

  get(): ServerAuto {
    return parseAuto(this.deps.store.getSetting<unknown>(SERVER_AUTO));
  }

  /** Change the settings; "with the computer" goes to Docker now (if it can). */
  async set(value: unknown): Promise<Result<{ auto: ServerAuto; applied: boolean }>> {
    const before = this.get();
    const auto = parseAuto(value);
    this.deps.store.setSetting(SERVER_AUTO, auto);
    let applied = true;
    if (auto.withComputer !== before.withComputer) {
      const result = await this.deps.server.setRestartPolicy(auto.withComputer);
      if ('error' in result) return result;
      applied = result.ok.applied;
    }
    if (JSON.stringify(auto.schedule) !== JSON.stringify(before.schedule)) {
      // A new schedule applies now.
      this.scheduled = null;
      void this.tick();
    }
    return { ok: { auto, applied } };
  }

  /** At launch: start the server if it should, and check the schedule every minute. */
  start(): void {
    void (async () => {
      const builtin = (await this.deps.server.startsWithApp?.()) ?? false;
      if (this.get().startWithApp || builtin) await this.ensure('start');
    })();
    void this.tick();
    this.timer = setInterval(() => void this.tick(), 60_000);
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** Quitting: whether to wait for the server to stop first. */
  stopsOnQuit(): boolean {
    return this.get().stopOnQuit && this.last !== null && this.last.state !== 'stopped';
  }

  /** Stop it before quitting (given up after `timeoutMs`). */
  async stopForQuit(timeoutMs = 20_000): Promise<void> {
    await Promise.race([
      this.deps.server.control('stop'),
      new Promise((resolve) => setTimeout(resolve, timeoutMs)),
    ]);
  }

  /** Check the server and the schedule now (a minute passed, or the computer woke up). */
  tick(): Promise<void> {
    this.ticking ??= this.runTick().finally(() => {
      this.ticking = null;
    });
    return this.ticking;
  }

  private async runTick(): Promise<void> {
    const { server } = this.deps;
    if (!(await server.isSetUp())) {
      this.last = null;
      return;
    }
    const step = scheduleStep(this.scheduled, this.get().schedule, this.deps.now?.() ?? new Date());
    this.scheduled = step.on;
    if (step.act) await this.ensure(step.act);
    else this.report(await server.check());
  }

  /** Start or stop it unless it already is. */
  private async ensure(act: 'start' | 'stop'): Promise<void> {
    const { server } = this.deps;
    const info = await server.check();
    const up = info.state !== 'stopped' && info.state !== 'not-set-up';
    if (info.state !== 'not-set-up' && up !== (act === 'start')) {
      const result = await server.control(act);
      if ('error' in result) console.warn(`server: couldn’t ${act} it:`, result.error);
      this.report(await server.check());
    } else {
      this.report(info);
    }
  }

  /** Remember the status (and tell the tray) after a check or a change made elsewhere. */
  report(info: LocalServerInfo): void {
    this.last = info.state === 'not-set-up' ? null : info;
    this.deps.onStatus?.(info);
  }
}
