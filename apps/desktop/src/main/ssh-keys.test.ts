import { utils } from 'ssh2';
import { describe, expect, it } from 'vitest';
import { newSshKeyPair } from './ssh-keys';

describe('newSshKeyPair', () => {
  it('only gives keys that can be read again (ssh2 breaks about 1 in 256)', () => {
    // 2000 pairs: with ssh2's own generator, about 8 of them would be unreadable.
    for (let i = 0; i < 2000; i++) {
      const pair = newSshKeyPair('test');
      const key = utils.parseKey(pair.private);
      expect(key).not.toBeInstanceOf(Error);
      const parsed = Array.isArray(key) ? key[0]! : (key as Exclude<typeof key, Error | unknown[]>);
      expect(parsed.getPublicSSH().length).toBe(51);
      expect(pair.public.endsWith(' test')).toBe(true);
    }
  });
});
