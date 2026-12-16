import { describe, expect, it } from 'vitest';
import { checkPin, hashPin, isPin, pinMatches, waitAfter } from './lock-pin';

// Each scrypt hash is slow on purpose (about half a second on a busy CI runner), and a test
// here makes up to seven.
describe('the lock PIN', { timeout: 30_000 }, () => {
  it('is 4 to 12 digits', () => {
    expect(isPin('1234')).toBe(true);
    expect(isPin('123456789012')).toBe(true);
    expect(isPin('123')).toBe(false);
    expect(isPin('1234567890123')).toBe(false);
    expect(isPin('12a4')).toBe(false);
    expect(isPin(1234)).toBe(false);
  });

  it('is kept as a salted hash, never the PIN', () => {
    const a = hashPin('2468');
    const b = hashPin('2468');
    expect(a.hash).not.toContain('2468');
    expect(a.salt).not.toBe(b.salt);
    expect(a.hash).not.toBe(b.hash);
    expect(pinMatches('2468', a)).toBe(true);
    expect(pinMatches('2469', a)).toBe(false);
  });

  it('waits after 5 wrong tries, twice as long each time, up to an hour', () => {
    expect([1, 4, 5, 6, 7].map(waitAfter)).toEqual([0, 0, 30_000, 60_000, 120_000]);
    expect(waitAfter(30)).toBe(3_600_000);
  });

  it('counts wrong tries and resets on the right one', () => {
    const stored = hashPin('2468');
    let tries = { failures: 0, until: 0 };
    const now = 1_000_000;
    for (let i = 1; i <= 4; i++) {
      const wrong = checkPin('0000', stored, tries, now);
      expect(wrong).toMatchObject({ ok: false, reason: 'wrong', retryAt: 0 });
      tries = wrong.tries;
    }
    const fifth = checkPin('0000', stored, tries, now);
    expect(fifth).toMatchObject({ ok: false, reason: 'wrong', retryAt: now + 30_000 });
    // While it waits, even the right PIN isn't tried.
    expect(checkPin('2468', stored, fifth.tries, now + 1_000)).toMatchObject({
      ok: false,
      reason: 'wait',
    });
    const right = checkPin('2468', stored, fifth.tries, now + 30_000);
    expect(right).toEqual({ ok: true, tries: { failures: 0, until: 0 } });
    // Not digits: just wrong.
    expect(checkPin('abcd', stored, { failures: 0, until: 0 }, now).ok).toBe(false);
  });
});
