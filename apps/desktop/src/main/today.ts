import type { Reminder, UpcomingEvent } from '@workspace/storage-local';

/** One of today's things, for the tray and the morning summary. */
export interface TodayItem {
  kind: 'event' | 'reminder';
  title: string;
  /** `HH:MM`, or null for an all-day event. */
  time: string | null;
  pageId: string;
}

export type UpcomingReminder = Omit<Reminder, 'blockId'> & { blockId: string | null };

const pad = (n: number) => String(n).padStart(2, '0');

/** A local day's wall-clock range, `YYYY-MM-DD` to the next day (as the date index wants). */
export function dayRange(now: Date): { from: string; to: string; start: number; end: number } {
  const start = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const end = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1);
  const day = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  return { from: day(start), to: day(end), start: start.getTime(), end: end.getTime() };
}

/**
 * Today's events (dated rows) and reminders, soonest first; all-day events first. An event
 * that started before today shows with no time (it's on all day, for today). A dated row's
 * own reminder isn't listed again.
 */
export function todayItems(
  events: readonly UpcomingEvent[],
  reminders: readonly UpcomingReminder[],
  now: Date,
): TodayItem[] {
  const { from, end } = dayRange(now);
  const items: TodayItem[] = [];
  for (const e of events) {
    const startsToday = e.start.slice(0, 10) === from;
    items.push({
      kind: 'event',
      title: e.title || 'Untitled',
      time: !e.allDay && startsToday && e.start.length > 10 ? e.start.slice(11, 16) : null,
      pageId: e.rowId,
    });
  }
  // A dated row's own reminder (a date property's, not at a block) is that event: shown once.
  const rows = new Set(events.map((e) => e.rowId));
  for (const r of reminders) {
    if (r.fireAt >= end || (r.blockId === null && rows.has(r.pageId))) continue;
    const at = new Date(r.fireAt);
    items.push({
      kind: 'reminder',
      title: r.text || r.pageTitle || 'Reminder',
      time: `${pad(at.getHours())}:${pad(at.getMinutes())}`,
      pageId: r.pageId,
    });
  }
  return items.sort((a, b) => (a.time ?? '').localeCompare(b.time ?? ''));
}

/** "3 today · next: Stand-up 10:00", or "Nothing today". */
export function todayLine(items: readonly TodayItem[], now: Date): string {
  if (items.length === 0) return 'Nothing today';
  const clock = `${pad(now.getHours())}:${pad(now.getMinutes())}`;
  const next = items.find((i) => i.time !== null && i.time >= clock);
  return next
    ? `${items.length} today · next: ${next.title} ${next.time}`
    : `${items.length} today`;
}

/** The morning summary's notification, or null when there's nothing today. */
export function morningSummary(
  items: readonly TodayItem[],
): { title: string; body: string } | null {
  if (items.length === 0) return null;
  const events = items.filter((i) => i.kind === 'event').length;
  const reminders = items.length - events;
  const counts = [
    events ? `${events} ${events === 1 ? 'event' : 'events'}` : '',
    reminders ? `${reminders} ${reminders === 1 ? 'reminder' : 'reminders'}` : '',
  ].filter(Boolean);
  const first = items.slice(0, 3).map((i) => (i.time ? `${i.time} ${i.title}` : i.title));
  return { title: `Today: ${counts.join(', ')}`, body: first.join('\n') };
}

/**
 * Whether the morning summary is due: at or after its time today, not yet shown today, and
 * not more than 6 hours late (an app started in the evening doesn't show the morning's).
 */
export function summaryDue(time: string | null, lastShown: string | null, now: Date): boolean {
  if (!time || !/^\d{2}:\d{2}$/.test(time)) return false;
  const { from } = dayRange(now);
  if (lastShown === from) return false;
  const [h, m] = time.split(':').map(Number) as [number, number];
  const at = new Date(now.getFullYear(), now.getMonth(), now.getDate(), h, m).getTime();
  return now.getTime() >= at && now.getTime() < at + 6 * 3_600_000;
}
