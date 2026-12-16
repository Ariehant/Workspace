import { describe, expect, it } from 'vitest';
import { welcomeSteps } from './welcome-tour';

describe('welcomeSteps', () => {
  it('asks where the work lives only where sync exists, and about importing only where it can', () => {
    expect(welcomeSteps({ sync: true, import: true })).toEqual(['hello', 'look', 'where', 'bring']);
    expect(welcomeSteps({ sync: false, import: true })).toEqual(['hello', 'look', 'bring']);
    expect(welcomeSteps({ sync: false, import: false })).toEqual(['hello', 'look']);
  });
});
