import { describe, expect, it } from 'vitest';
import { decodeInviteCode, encodeInviteCode, type InviteCode } from './invite-code';

const code: InviteCode = {
  host: '203.0.113.7',
  port: 2222,
  fingerprint: `SHA256:${'A'.repeat(42)}Q`,
  token: 'kq3-Lx_9aZ0bCdEfGhIjKl',
  email: 'bob@lab.io',
  workspace: 'Robotics läb',
  role: 'Editor',
};

describe('invite codes', () => {
  it('round-trips, with spaces and line breaks pasted in', () => {
    const text = encodeInviteCode(code);
    expect(text).toMatch(/^wsinv1:[\w-]+$/);
    expect(decodeInviteCode(text)).toEqual(code);
    const wrapped = `  ${text.slice(0, 30)}\n${text.slice(30)} \n`;
    expect(decodeInviteCode(wrapped)).toEqual(code);
  });

  it('refuses what isn’t one, or has a bad field', () => {
    expect(decodeInviteCode('hello')).toBeNull();
    expect(decodeInviteCode('wsinv1:!!!')).toBeNull();
    expect(decodeInviteCode(encodeInviteCode({ ...code, host: '-oProxyCommand=x' }))).toBeNull();
    expect(decodeInviteCode(encodeInviteCode({ ...code, port: 70000 }))).toBeNull();
    expect(decodeInviteCode(encodeInviteCode({ ...code, fingerprint: 'MD5:aa' }))).toBeNull();
    expect(decodeInviteCode(encodeInviteCode({ ...code, token: 'short' }))).toBeNull();
    expect(decodeInviteCode(encodeInviteCode({ ...code, email: 'nobody' }))).toBeNull();
  });
});
