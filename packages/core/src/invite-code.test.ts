import { describe, expect, it } from 'vitest';
import { decodeInviteCode, encodeInviteCode, keyBody, type InviteCode } from './invite-code';

const code: InviteCode = {
  host: '203.0.113.7',
  port: 2222,
  fingerprint: `SHA256:${'A'.repeat(42)}Q`,
  token: 'kq3-Lx_9aZ0bCdEfGhIjKl',
  email: 'bob@lab.io',
  workspace: 'Robotics läb',
  owner: 'Ada Lovelace',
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

  it('says whose workspace it is when it knows (older codes don’t)', () => {
    const { owner: _owner, ...older } = code;
    expect(decodeInviteCode(encodeInviteCode(older))?.owner).toBeNull();
    expect(decodeInviteCode(encodeInviteCode(code))?.owner).toBe('Ada Lovelace');
  });

  it('carries a relay (the VPS, its key, the port there, the join key), with or without a direct address', () => {
    const key = `-----BEGIN OPENSSH PRIVATE KEY-----\n${'b3BlbnNzaC1rZXktdjEAAAAABG5vbmUAAAAEbm9uZQ'.repeat(5)}\n-----END OPENSSH PRIVATE KEY-----\n`;
    const relay = {
      host: 'vps.example.net',
      port: 22,
      user: 'relay',
      fingerprint: `SHA256:${'B'.repeat(42)}Q`,
      remotePort: 41234,
      key,
    };
    const only = { ...code, host: '', port: 0, relay };
    const decoded = decodeInviteCode(encodeInviteCode(only))!;
    expect({ ...decoded, relay: { ...decoded.relay, key: keyBody(decoded.relay!.key) } }).toEqual({
      ...only,
      relay: { ...relay, key: keyBody(key) },
    });
    expect(decoded.relay!.key).toMatch(/^-----BEGIN OPENSSH PRIVATE KEY-----\n[\w+/]{70}\n/);
    expect(decodeInviteCode(encodeInviteCode({ ...code, relay }))?.host).toBe('203.0.113.7');
    // No direct address and no relay: not a code.
    expect(decodeInviteCode(encodeInviteCode({ ...code, host: '', port: 0 }))).toBeNull();
    expect(
      decodeInviteCode(encodeInviteCode({ ...only, relay: { ...relay, user: '-oX' } })),
    ).toBeNull();
    expect(
      decodeInviteCode(encodeInviteCode({ ...only, relay: { ...relay, remotePort: 0 } })),
    ).toBeNull();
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
