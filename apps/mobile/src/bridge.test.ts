import { describe, expect, it } from 'vitest';
import { backAction, sharedItem, takeShares, type SharedItem } from './bridge';

describe('sharedItem', () => {
  it('a link alone: the page title when the app sent one, the link in the note', () => {
    expect(
      sharedItem({ title: 'Servo tuning guide', texts: ['https://example.com/servo'] }),
    ).toEqual({ title: 'Servo tuning guide', note: 'https://example.com/servo' });
    expect(sharedItem({ title: '', texts: [' https://example.com/servo '] })).toEqual({
      title: 'https://example.com/servo',
      note: 'https://example.com/servo',
    });
  });

  it('text: its first line is the title, the rest the note', () => {
    expect(sharedItem({ title: '', texts: ['Gripper torque\nlimit 2.5 Nm\nchecked'] })).toEqual({
      title: 'Gripper torque',
      note: 'limit 2.5 Nm\nchecked',
    });
    expect(sharedItem({ title: 'From chat', texts: ['call the vendor', 'about motors'] })).toEqual({
      title: 'From chat',
      note: 'call the vendor\nabout motors',
    });
  });

  it('nothing to take (files only) is null; long titles are cut', () => {
    expect(sharedItem({ title: '', texts: [] })).toBeNull();
    expect(sharedItem({ title: '  ', texts: ['  '] })).toBeNull();
    const long = sharedItem({ title: '', texts: ['x'.repeat(500)] })!;
    expect(long.title).toHaveLength(200);
    expect(long.title.endsWith('…')).toBe(true);
  });
});

describe('backAction', () => {
  const doc = (open: boolean) => ({ querySelector: () => (open ? ({} as Element) : null) });

  it('closes what is open first, then goes back, then leaves', () => {
    expect(backAction(true, doc(true))).toBe('close');
    expect(backAction(false, doc(true))).toBe('close');
    expect(backAction(true, doc(false))).toBe('back');
    expect(backAction(false, doc(false))).toBe('leave');
  });
});

describe('takeShares (iOS share extension)', () => {
  const host = () => {
    const shared: SharedItem[] = [];
    return { shared, share: (item: SharedItem) => shared.push(item) };
  };

  it('hands over every waiting share, oldest first, and skips empty ones', async () => {
    const to = host();
    await takeShares(
      {
        take: async () => ({
          shares: [
            { title: 'Servo tuning guide', texts: ['https://example.com/servo'] },
            { title: '', texts: [] },
            { title: '', texts: ['Gripper torque\nlimit 2.5 Nm'] },
          ],
        }),
      },
      to,
    );
    expect(to.shared).toEqual([
      { title: 'Servo tuning guide', note: 'https://example.com/servo' },
      { title: 'Gripper torque', note: 'limit 2.5 Nm' },
    ]);
  });

  it('an inbox that fails or is empty hands over nothing', async () => {
    const to = host();
    await takeShares({ take: () => Promise.reject(new Error('not implemented')) }, to);
    await takeShares({ take: async () => ({ shares: [] }) }, to);
    expect(to.shared).toEqual([]);
  });
});
