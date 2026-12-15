import { describe, expect, it } from 'vitest';
import { createSecrets, readStored, secretPolicy, type Keyring } from './keyring';

/**
 * A fake `safeStorage`: "encrypts" with a prefix, `v11` with a keyring and `v10` without one
 * (as Chromium does on Linux). Like Electron, `basic_text` is off until asked for.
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
      if (text.startsWith('v11') && prefix !== 'v11') throw new Error('Error while decrypting');
      return text.slice(3);
    },
  };
}
const os = (text: string) =>
  JSON.stringify({ enc: 'os', value: Buffer.from(text, 'latin1').toString('base64') });
const plain = (text: string) => JSON.stringify({ enc: 'plain', value: text });

describe('secretPolicy', () => {
  it('saves only with a secure keyring', () => {
    expect(secretPolicy(keyring('gnome_libsecret'), 'linux').persist).toBe(true);
    expect(secretPolicy(keyring('kwallet6'), 'linux').persist).toBe(true);
    expect(secretPolicy(keyring('unknown'), 'win32').persist).toBe(true);
    expect(secretPolicy(keyring('unknown'), 'darwin').persist).toBe(true);
    expect(secretPolicy(keyring('basic_text'), 'linux').persist).toBe(false);
    expect(secretPolicy(keyring('basic_text', true), 'linux').persist).toBe(false);
    expect(secretPolicy(keyring('unknown'), 'linux').persist).toBe(false);
    expect(secretPolicy(keyring('gnome_libsecret', false), 'linux').persist).toBe(false);
    expect(secretPolicy(keyring('unknown', false), 'darwin').persist).toBe(false);
  });

  it('lets the tests turn basic_text on (Linux only)', () => {
    const ring = keyring('basic_text');
    expect(secretPolicy(ring, 'linux', true).persist).toBe(true);
    expect(ring.isEncryptionAvailable()).toBe(true);
    expect(secretPolicy(keyring('unknown', false), 'darwin', true).persist).toBe(false);
  });

  it('knows fixed-key bytes on Linux with a keyring', () => {
    const policy = secretPolicy(keyring('gnome_libsecret'), 'linux');
    expect(policy.weak(Buffer.from('v10x'))).toBe(true);
    expect(policy.weak(Buffer.from('v11x'))).toBe(false);
    expect(secretPolicy(keyring('unknown'), 'darwin').weak(Buffer.from('v10x'))).toBe(false);
  });
});

describe('readStored', () => {
  const ring = keyring('basic_text', true);
  const policy = secretPolicy(ring, 'linux');
  it('moves plain and fixed-key secrets, leaves what it cannot read', () => {
    expect(readStored(ring, policy, { enc: 'plain', value: 'p' })).toEqual({
      secret: 'p',
      move: true,
    });
    const v10 = Buffer.from('v10p').toString('base64');
    expect(readStored(ring, policy, { enc: 'os', value: v10 })).toEqual({
      secret: 'p',
      move: true,
    });
    const v11 = Buffer.from('v11p').toString('base64');
    expect(readStored(ring, policy, { enc: 'os', value: v11 })).toEqual({
      secret: null,
      move: false,
    });
  });
});

describe('createSecrets', () => {
  const make = (ring: Keyring) => {
    let n = 0;
    return createSecrets(
      ring,
      () => secretPolicy(ring, 'linux'),
      () => `id${++n}`,
    );
  };

  it('seals with the keyring', () => {
    const secrets = make(keyring('gnome_libsecret'));
    const sealed = secrets.seal('token');
    expect(sealed).toBe(os('v11token'));
    expect(secrets.unseal(sealed)).toBe('token');
    expect(secrets.secureStorage()).toBe(true);
  });

  it('keeps it in memory without one: nothing secret is written', () => {
    const secrets = make(keyring('basic_text'));
    const sealed = secrets.seal('token');
    expect(sealed).toBe(JSON.stringify({ enc: 'session', id: 'id1' }));
    expect(sealed).not.toContain('token');
    expect(secrets.unseal(sealed)).toBe('token');
    expect(secrets.secureStorage()).toBe(false);
    // After a restart (a new run's memory), it's gone: sign in again.
    expect(make(keyring('basic_text')).unseal(sealed)).toBeNull();
    expect(secrets.unseal('not json')).toBeNull();
  });

  function disk(rows: Record<string, string>) {
    return {
      rows,
      ids: () => Object.keys(rows),
      get: (id: string) => rows[id] ?? null,
      set: (id: string, sealed: string) => void (rows[id] = sealed),
    };
  }

  it('takes old plain-text tokens off disk, keeping them for this run', () => {
    const secrets = make(keyring('basic_text'));
    const accounts = disk({ a: plain('pw'), b: os('v10tok'), c: os('v11kept') });
    expect(secrets.migrate(accounts)).toBe(2);
    expect(accounts.rows.a).toBe(JSON.stringify({ enc: 'session', id: 'id1' }));
    expect(accounts.rows.b).toBe(JSON.stringify({ enc: 'session', id: 'id2' }));
    // Sealed by a keyring that isn't here this run: left for when it is.
    expect(accounts.rows.c).toBe(os('v11kept'));
    expect(secrets.unseal(accounts.rows.a!)).toBe('pw');
    expect(secrets.unseal(accounts.rows.b!)).toBe('tok');
    expect(JSON.stringify(accounts.rows)).not.toContain('pw');
  });

  it('seals old ones with the keyring that is there now', () => {
    const secrets = make(keyring('kwallet5'));
    const accounts = disk({ a: plain('pw'), b: os('v10tok'), c: os('v11ok') });
    expect(secrets.migrate(accounts)).toBe(2);
    expect(accounts.rows).toEqual({ a: os('v11pw'), b: os('v11tok'), c: os('v11ok') });
  });
});
