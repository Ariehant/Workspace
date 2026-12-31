import { describe, expect, it } from 'vitest';
import { withChanges } from './mail-view';

const thread = (id: string, unread = true) => ({ account: 'a', id, unread });

describe('withChanges', () => {
  it('keeps a change for a list asked for before it was made', () => {
    // Opened from the Inbox and marked read (after list request 1) while list 1 was loading.
    const changes = new Map([['a\nt1', { unread: false, after: 1 }]]);
    expect(withChanges(changes, [thread('t1'), thread('t2')], 1)).toEqual([
      thread('t1', false),
      thread('t2'),
    ]);
    expect(changes.size).toBe(1);
  });

  it('drops a change once a list asked for after it comes back', () => {
    const changes = new Map([['a\nt1', { unread: false, after: 1 }]]);
    // The server says unread again (marked unread elsewhere): that wins.
    expect(withChanges(changes, [thread('t1')], 2)).toEqual([thread('t1')]);
    expect(changes.size).toBe(0);
  });

  it('leaves out an archived thread, and keeps one changed only in another way', () => {
    const changes = new Map<string, { archived?: boolean; unread?: boolean; after: number }>([
      ['a\nt1', { archived: true, after: 3 }],
      ['a\nt2', { after: 3 }],
    ]);
    expect(withChanges(changes, [thread('t1'), thread('t2')], 3)).toEqual([thread('t2')]);
  });
});
