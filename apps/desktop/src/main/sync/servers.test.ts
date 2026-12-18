import { describe, expect, it } from 'vitest';
import { secretPolicy, type Keyring } from '../secrets';
import { SERVERS, SavedServers, type StoredServer } from './servers';

/** A keyring that "encrypts" with a prefix (or none: `basic_text`, nothing kept on disk). */
function keyring(available: boolean): Keyring {
  return {
    isEncryptionAvailable: () => available,
    getSelectedStorageBackend: () => (available ? 'gnome_libsecret' : 'basic_text'),
    encryptString: (text) => Buffer.from(`v11${text}`, 'latin1'),
    decryptString: (bytes) => bytes.toString('latin1').slice(3),
  };
}

function setup(available = true) {
  const settings = new Map<string, unknown>();
  const store = {
    getSetting: <T>(key: string) => settings.get(key) as T | undefined,
    setSetting: (key: string, value: unknown) => void settings.set(key, value),
  };
  const ring = keyring(available);
  const servers = new SavedServers(store, ring, () => secretPolicy(ring, 'linux', {}));
  return { settings, servers };
}

const ada = { id: 'u1', email: 'ada@lab.io', name: 'Ada' };

describe('saved servers', () => {
  it('remembers each server once, with its latest account', () => {
    const { servers } = setup();
    const a = servers.remember('https://a.example', ada);
    servers.remember('https://b.example', null);
    const again = servers.remember('https://a.example', { ...ada, name: 'Ada L.' });
    expect(again.id).toBe(a.id);
    expect(servers.list().map((s) => s.url)).toEqual(['https://a.example', 'https://b.example']);
    expect(servers.byUrl('https://a.example')?.account?.name).toBe('Ada L.');
  });

  it('keeps a server’s sign-in sealed, and forgets it', () => {
    const { servers, settings } = setup();
    const a = servers.remember('https://a.example', ada);
    servers.setSecret(a.id, 'token', 'secret-token');
    const saved = (settings.get(SERVERS) as StoredServer[])[0]!;
    expect(saved.token?.enc).toBe('os');
    expect(JSON.stringify(saved)).not.toContain('secret-token"');
    expect(servers.secret(a.id, 'token')).toBe('secret-token');
    servers.setSecret(a.id, 'token', null);
    expect(servers.secret(a.id, 'token')).toBeNull();
  });

  it('without a keyring, holds secrets for this run only', () => {
    const { servers, settings } = setup(false);
    const a = servers.remember('https://a.example', ada);
    servers.setSecret(a.id, 'key', 'private-key');
    expect((settings.get(SERVERS) as StoredServer[])[0]!.key).toBeNull();
    expect(servers.secret(a.id, 'key')).toBe('private-key');
    servers.remove(a.id);
    expect(servers.secret(a.id, 'key')).toBeNull();
    expect(servers.list()).toEqual([]);
  });
});
