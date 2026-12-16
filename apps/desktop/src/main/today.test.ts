import type { UpcomingEvent } from '@workspace/storage-local';
import { describe, expect, it } from 'vitest';
import {
  dayRange,
  morningSummary,
  summaryDue,
  todayItems,
  todayLine,
  type UpcomingReminder,
} from './today';

const now = new Date(2026, 11, 16, 9, 30);

const event = (rowId: string, title: string, start: string, allDay = false): UpcomingEvent => ({
  rowId,
  title,
  icon: null,
  databaseId: 'db',
  databaseTitle: 'Meetings',
  propertyId: 'date',
  start,
  end: start,
  allDay,
});

const reminder = (
  pageId: string,
  text: string,
  at: Date,
  blockId: string | null = 'b1',
): UpcomingReminder => ({ pageId, blockId, fireAt: at.getTime(), text, pageTitle: 'Page' });

describe('dayRange', () => {
  it("gives the local day's wall-clock range", () => {
    const range = dayRange(now);
    expect(range.from).toBe('2026-12-16');
    expect(range.to).toBe('2026-12-17');
    expect(range.end - range.start).toBe(24 * 3_600_000);
  });
});

describe('todayItems', () => {
  it('lists events and reminders, all-day first, then by time', () => {
    const items = todayItems(
      [event('r1', 'Stand-up', '2026-12-16T10:00'), event('r2', 'Offsite', '2026-12-16', true)],
      [reminder('p1', 'Call the bank', new Date(2026, 11, 16, 14, 15))],
      now,
    );
    expect(items).toEqual([
      { kind: 'event', title: 'Offsite', time: null, pageId: 'r2' },
      { kind: 'event', title: 'Stand-up', time: '10:00', pageId: 'r1' },
      { kind: 'reminder', title: 'Call the bank', time: '14:15', pageId: 'p1' },
    ]);
  });

  it('shows an event that started before today without a time', () => {
    const [item] = todayItems([event('r1', 'Trip', '2026-12-14T08:00')], [], now);
    expect(item?.time).toBeNull();
  });

  it("leaves out tomorrow's reminders and a dated row's own reminder", () => {
    const items = todayItems(
      [event('r1', 'Stand-up', '2026-12-16T10:00')],
      [
        reminder('r1', 'Stand-up', new Date(2026, 11, 16, 9, 50), null),
        reminder('p2', 'Tomorrow', new Date(2026, 11, 17, 9, 0)),
      ],
      now,
    );
    expect(items.map((i) => i.title)).toEqual(['Stand-up']);
  });
});

describe('todayLine', () => {
  it('says how many and what is next', () => {
    const items = todayItems(
      [event('r1', 'Early', '2026-12-16T08:00'), event('r2', 'Stand-up', '2026-12-16T10:00')],
      [],
      now,
    );
    expect(todayLine(items, now)).toBe('2 today · next: Stand-up 10:00');
    expect(todayLine(items, new Date(2026, 11, 16, 18, 0))).toBe('2 today');
    expect(todayLine([], now)).toBe('Nothing today');
  });
});

describe('morningSummary', () => {
  it('counts events and reminders and lists the first three', () => {
    const items = todayItems(
      [event('r1', 'A', '2026-12-16T10:00'), event('r2', 'B', '2026-12-16T11:00')],
      [
        reminder('p1', 'C', new Date(2026, 11, 16, 12, 0)),
        reminder('p2', 'D', new Date(2026, 11, 16, 13, 0)),
      ],
      now,
    );
    expect(morningSummary(items)).toEqual({
      title: 'Today: 2 events, 2 reminders',
      body: '10:00 A\n11:00 B\n12:00 C',
    });
    expect(morningSummary(items.slice(0, 1))?.title).toBe('Today: 1 event');
    expect(morningSummary([])).toBeNull();
  });
});

describe('summaryDue', () => {
  it('is due once a day, from its time, for six hours', () => {
    expect(summaryDue('09:00', null, now)).toBe(true);
    expect(summaryDue('09:00', '2026-12-16', now)).toBe(false);
    expect(summaryDue('09:00', '2026-12-15', now)).toBe(true);
    expect(summaryDue('10:00', null, now)).toBe(false);
    expect(summaryDue('09:00', null, new Date(2026, 11, 16, 15, 1))).toBe(false);
    expect(summaryDue(null, null, now)).toBe(false);
    expect(summaryDue('nine', null, now)).toBe(false);
  });
});
