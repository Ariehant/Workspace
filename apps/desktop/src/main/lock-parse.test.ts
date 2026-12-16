import { describe, expect, it } from 'vitest';
import { parseLockConfigure, parseLockProof } from './lock';

describe('what the renderer may send the lock', () => {
  it('takes a mode, a choice of minutes and a PIN', () => {
    expect(parseLockConfigure({ mode: 'idle', idleMinutes: 15, newPin: '2468' })).toEqual({
      mode: 'idle',
      idleMinutes: 15,
      newPin: '2468',
    });
    expect(parseLockConfigure({ mode: 'off', idleMinutes: 15 })).toEqual({
      mode: 'off',
      idleMinutes: 15,
    });
    expect(parseLockConfigure({ mode: 'idle', idleMinutes: 1 })).toBeNull();
    expect(parseLockConfigure({ mode: 'always', idleMinutes: 15 })).toBeNull();
    expect(parseLockConfigure({ mode: 'start', idleMinutes: 15, newPin: '12' })).toBeNull();
  });

  it('takes the computer’s sign-in or a PIN as proof', () => {
    expect(parseLockProof({ system: true })).toEqual({ system: true });
    expect(parseLockProof({ pin: '2468' })).toEqual({ pin: '2468' });
    expect(parseLockProof({ system: 'yes' })).toBeNull();
    expect(parseLockProof(null)).toBeNull();
  });
});
