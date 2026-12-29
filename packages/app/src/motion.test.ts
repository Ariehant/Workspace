import { motionLevel } from '@workspace/ui';
import { describe, expect, it } from 'vitest';

describe('motion level', () => {
  const roomy = { reduced: false, memory: 8, cores: 8 };

  it('is full on a roomy computer, light with little memory or few cores', () => {
    expect(motionLevel('auto', roomy)).toBe('full');
    expect(motionLevel('auto', { ...roomy, memory: 4 })).toBe('light');
    expect(motionLevel('auto', { ...roomy, memory: 2 })).toBe('light');
    expect(motionLevel('auto', { ...roomy, cores: 4 })).toBe('light');
  });

  it('is full when the browser says nothing about the computer', () => {
    expect(motionLevel('auto', { reduced: false })).toBe('full');
  });

  it('follows a choice, but the system’s “reduce motion” always turns it off', () => {
    expect(motionLevel('light', roomy)).toBe('light');
    expect(motionLevel('full', { ...roomy, memory: 2 })).toBe('full');
    expect(motionLevel('off', roomy)).toBe('off');
    expect(motionLevel('full', { ...roomy, reduced: true })).toBe('off');
    expect(motionLevel('auto', { ...roomy, reduced: true })).toBe('off');
  });
});
