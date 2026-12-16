import { describe, expect, it } from 'vitest';
import {
  encodeCommand,
  helloResult,
  helloScript,
  pkcheckResult,
  processSubject,
} from './lock-verify';

describe('Windows Hello', () => {
  it('reads UserConsentVerifier’s answer', () => {
    expect(helloResult('Verified\r\n')).toBe('ok');
    expect(helloResult('Canceled')).toBe('denied');
    expect(helloResult('RetriesExhausted')).toBe('denied');
    expect(helloResult('NotConfiguredForUser')).toBe('unavailable');
    expect(helloResult('DeviceBusy')).toBe('error');
    expect(helloResult('')).toBe('error');
  });

  it('passes its script as UTF-16LE base64', () => {
    const script = helloScript('verify');
    expect(script).toContain("RequestVerificationAsync('Unlock Workspace')");
    expect(helloScript('check')).toContain('CheckAvailabilityAsync');
    expect(Buffer.from(encodeCommand(script), 'base64').toString('utf16le')).toBe(script);
  });
});

describe('polkit', () => {
  it('reads pkcheck’s exit code', () => {
    expect([0, 1, 2, 3, 127].map(pkcheckResult)).toEqual([
      'ok',
      'denied',
      'unavailable',
      'denied',
      'error',
    ]);
  });

  it('names this process by pid, start time and uid', () => {
    // A command name with spaces and a parenthesis, as /proc allows.
    const fields = Array.from({ length: 50 }, (_, i) => String(i + 3));
    const stat = `4242 (work space) x) ${fields.join(' ')}`;
    // Field 22 (start time) is the 20th after the command name.
    expect(processSubject(4242, stat, 1000)).toBe('4242,22,1000');
  });
});
