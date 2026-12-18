/**
 * A new ed25519 key pair in OpenSSH's formats. ssh2's `generateKeyPairSync` (1.17) strips every
 * leading zero byte of the public key's BIT STRING, not just the unused-bits byte, so a public
 * key that starts with 0x00 (about 1 in 256) comes out 31 bytes long and the private key can't
 * be read again, by ssh2 or by OpenSSH. Such a pair is thrown away and another one made.
 */
import ssh2 from 'ssh2';

const { utils } = ssh2;

export function newSshKeyPair(comment?: string): { private: string; public: string } {
  for (let attempt = 0; attempt < 32; attempt++) {
    const pair = utils.generateKeyPairSync('ed25519', comment ? { comment } : undefined);
    const parsed = utils.parseKey(pair.private);
    const key = Array.isArray(parsed) ? parsed[0] : parsed;
    if (key && !(key instanceof Error) && key.getPublicSSH().length === 51) return pair;
  }
  throw new Error('Couldn’t make an SSH key.');
}
