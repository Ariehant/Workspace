import { describe, expect, it } from 'vitest';
import {
  SecretSlot,
  readSecret,
  sealSecret,
  secretPolicy,
  type Keyring,
  type StoredSecret,
} from './secrets';

/**
 * A fake `safeStorage`: "encrypts" with a prefix, `v11` with a keyring and `v10` without one
 * (as Chromium does on Linux). As Electron, `basic_text` is off until asked for.
 */
function keyring(backend: string, available = backend !== 'basic_text'): Keyring {
  let on = available;
  const prefix = backend === 'basic_text' ? 'v10' : 'v11';
  return {
    isEncryptionAvailable: () => on,
    getSelectedStorageBackend: () => backend,
    setUsePlainTextEncryption: (plain) => {
      if (backend === 'basic_text') on = plain;
    },
    encryptString: (text) => {
      if (!on) throw new Error('Encryption is not available');
      return Buffer.from(`${prefix}${text}`, 'latin1');
    },
    decryptString: (bytes) => {
      if (!on) throw new Error('Encryption is not available');
      const text = bytes.toString('latin1');
      // v11 needs the keyring's key; v10 is the fixed one, readable anywhere.
      if (text.startsWith('v11') && prefix !== 'v11') throw new Error('Error while decrypting');
      return text.slice(3);
    },
  };
}
const os = (text: string): StoredSecret => ({
  enc: 'os',
  value: Buffer.from(text, 'latin1').toString('base64'),
});

describe('secretPolicy', () => {
  it('saves with a real keyring', () => {
    for (const backend of ['gnome_libsecret', 'kwallet', 'kwallet5', 'kwallet6']) {
      expect(secretPolicy(keyring(backend), 'linux', {}).persist).toBe(true);
    }
    expect(secretPolicy(keyring('unknown'), 'darwin', {}).persist).toBe(true);
    expect(secretPolicy(keyring('unknown'), 'win32', {}).persist).toBe(true);
  });

  it("doesn't with no keyring, Linux's basic_text, or before ready", () => {
    expect(secretPolicy(keyring('basic_text'), 'linux', {}).persist).toBe(false);
    // Plain-text encryption on (as to read an old secret): still not for saving.
    expect(secretPolicy(keyring('basic_text', true), 'linux', {}).persist).toBe(false);
    expect(secretPolicy(keyring('unknown'), 'linux', {}).persist).toBe(false);
    expect(secretPolicy(keyring('gnome_libsecret', false), 'linux', {}).persist).toBe(false);
    expect(secretPolicy(keyring('unknown', false), 'darwin', {}).persist).toBe(false);
    expect(secretPolicy(keyring('unknown', false), 'win32', {}).persist).toBe(false);
  });

  it('lets the end-to-end tests turn on and accept basic_text, and nothing else', () => {
    const e2e = { WORKSPACE_E2E: '1', WORKSPACE_E2E_PLAIN_KEYRING: '1' };
    const ring = keyring('basic_text');
    expect(secretPolicy(ring, 'linux', { WORKSPACE_E2E_PLAIN_KEYRING: '1' }).persist).toBe(false);
    expect(ring.isEncryptionAvailable()).toBe(false);
    expect(secretPolicy(ring, 'linux', e2e).persist).toBe(true);
    expect(ring.isEncryptionAvailable()).toBe(true);
    expect(secretPolicy(keyring('unknown'), 'linux', e2e).persist).toBe(false);
  });
});

describe('reading and saving', () => {
  const secure = keyring('gnome_libsecret');
  const basic = keyring('basic_text');
  const securePolicy = secretPolicy(secure, 'linux', {});
  const basicPolicy = secretPolicy(basic, 'linux', {});

  it('seals only with a secure keyring', () => {
    expect(sealSecret(secure, securePolicy, 't')).toEqual(os('v11t'));
    expect(sealSecret(basic, basicPolicy, 't')).toBeNull();
  });

  it('keeps what the keyring sealed', () => {
    expect(readSecret(secure, securePolicy, os('v11t'))).toEqual({ secret: 't', action: 'keep' });
    expect(readSecret(secure, securePolicy, null)).toEqual({ secret: null, action: 'keep' });
  });

  it('moves a plain or fixed-key secret: sealed again with a keyring, else off disk', () => {
    const plain: StoredSecret = { enc: 'plain', value: 't' };
    expect(readSecret(secure, securePolicy, plain)).toEqual({ secret: 't', action: 'reseal' });
    expect(readSecret(secure, securePolicy, os('v10t'))).toEqual({ secret: 't', action: 'reseal' });
    expect(readSecret(basic, basicPolicy, plain)).toEqual({ secret: 't', action: 'delete' });
    expect(readSecret(basic, basicPolicy, os('v10t'))).toEqual({ secret: 't', action: 'delete' });
  });

  it("leaves a keyring's secret it can't read this run (the keyring may be back next time)", () => {
    expect(readSecret(basic, basicPolicy, os('v11t'))).toEqual({ secret: null, action: 'keep' });
    const off = keyring('gnome_libsecret', false);
    expect(readSecret(off, secretPolicy(off, 'linux', {}), os('v11t'))).toEqual({
      secret: null,
      action: 'keep',
    });
  });

  it('reads an old fixed-key secret with no keyring (turning plain-text decryption on)', () => {
    const ring = keyring('basic_text');
    const policy = secretPolicy(ring, 'linux', {});
    expect(readSecret(ring, policy, os('v10t'))).toEqual({ secret: 't', action: 'delete' });
    // ...and still saves nothing.
    expect(secretPolicy(ring, 'linux', {}).persist).toBe(false);
  });

  it('keeps v10 on macOS (its key is in the Keychain)', () => {
    const mac = keyring('basic_text', true);
    expect(readSecret(mac, secretPolicy(mac, 'darwin', {}), os('v10t'))).toEqual({
      secret: 't',
      action: 'keep',
    });
  });
});

describe('SecretSlot', () => {
  function slot(ring: Keyring, initial: StoredSecret | null = null) {
    const disk = { value: initial, writes: 0 };
    const s = new SecretSlot({
      keyring: ring,
      policy: () => secretPolicy(ring, 'linux', {}),
      load: () => disk.value,
      save: (stored) => {
        disk.value = stored;
        disk.writes++;
      },
    });
    return { s, disk };
  }

  it('saves with a keyring', () => {
    const { s, disk } = slot(keyring('kwallet6'));
    s.set('token');
    expect(disk.value).toEqual(os('v11token'));
    expect(s.get()).toBe('token');
    expect(s.sessionOnly).toBe(false);
    s.set(null);
    expect(disk.value).toBeNull();
    expect(s.get()).toBeNull();
  });

  it('keeps it in memory only without one, and never writes it', () => {
    const { s, disk } = slot(keyring('basic_text'));
    s.set('token');
    expect(disk.value).toBeNull();
    expect(s.get()).toBe('token');
    expect(s.sessionOnly).toBe(true);
    s.set(null);
    expect(s.get()).toBeNull();
    expect(s.sessionOnly).toBe(false);
  });

  it('uses an old plain-text token for this run, then deletes it', () => {
    const { s, disk } = slot(keyring('basic_text'), { enc: 'plain', value: 'old' });
    expect(s.get()).toBe('old');
    expect(disk.value).toBeNull();
    expect(s.get()).toBe('old');
    expect(s.sessionOnly).toBe(true);
    expect(disk.writes).toBe(1);
  });

  it('seals an old fixed-key token with the keyring that is there now', () => {
    const { s, disk } = slot(keyring('gnome_libsecret'), os('v10old'));
    expect(s.get()).toBe('old');
    expect(disk.value).toEqual(os('v11old'));
    expect(s.get()).toBe('old');
    expect(disk.writes).toBe(1);
  });
});
