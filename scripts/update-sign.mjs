// Signed updates (packages/hub/src/update-signature.ts): the key, and signing feed files.
//
//   node scripts/update-sign.mjs keypair
//       A new key pair, as shell assignments: UPDATE_SIGNING_KEY (the private key, PKCS#8 PEM,
//       for the repository secret of that name) and UPDATE_PUBLIC_KEY (what builds carry);
//       `--json` for a JSON object instead.
//   node scripts/update-sign.mjs public
//       UPDATE_PUBLIC_KEY for the private key in $UPDATE_SIGNING_KEY.
//   node scripts/update-sign.mjs sign <desktop|calendar> <win32|linux|linux-deb|darwin> <feed.yml>
//       Signs the feed file with $UPDATE_SIGNING_KEY: adds its workspaceSignature line (for
//       linux-deb, the workspaceSignatureDeb line, over the .deb the Linux feed lists).
import { createPrivateKey, createPublicKey, generateKeyPairSync, sign, verify } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { signatureField, updateMessage } from '../packages/hub/src/update-signature.ts';

const [command, ...args] = process.argv.slice(2);

function privateKey() {
  const pem = process.env.UPDATE_SIGNING_KEY;
  if (!pem?.trim()) throw new Error('UPDATE_SIGNING_KEY is not set');
  const key = createPrivateKey(pem);
  if (key.asymmetricKeyType !== 'ed25519')
    throw new Error('UPDATE_SIGNING_KEY: not an Ed25519 key');
  return key;
}

const publicBase64 = (key) =>
  createPublicKey(key).export({ format: 'der', type: 'spki' }).toString('base64');

/** The feed's version, and its main file's SHA-512 (top-level keys, as electron-builder writes them). */
export function feedFields(yml) {
  const field = (name) => {
    const match = new RegExp(`^${name}:\\s*['"]?([^'"\\s]+)['"]?\\s*$`, 'm').exec(yml);
    if (!match) throw new Error(`The feed file has no top-level ${name}`);
    return match[1];
  };
  return { version: field('version'), sha512: field('sha512') };
}

/** The feed's version, and the SHA-512 of the .deb in its `files` list. */
export function debFields(yml) {
  const version = /^version:\s*['"]?([^'"\s]+)['"]?\s*$/m.exec(yml)?.[1];
  if (!version) throw new Error('The feed file has no top-level version');
  const match = /^\s*- url:\s*['"]?[^'"\s]+\.deb['"]?\s*\n\s+sha512:\s*['"]?([^'"\s]+)/m.exec(yml);
  if (!match) throw new Error('The feed file lists no .deb');
  return { version, sha512: match[1] };
}

if (command === 'keypair') {
  const { privateKey: key } = generateKeyPairSync('ed25519');
  const pair = {
    UPDATE_SIGNING_KEY: key.export({ format: 'pem', type: 'pkcs8' }).toString().trim(),
    UPDATE_PUBLIC_KEY: publicBase64(key),
  };
  if (args.includes('--json')) console.log(JSON.stringify(pair));
  else for (const [name, value] of Object.entries(pair)) console.log(`${name}='${value}'`);
} else if (command === 'public') {
  console.log(publicBase64(privateKey()));
} else if (command === 'sign') {
  const [app, platform, file] = args;
  if (
    !['desktop', 'calendar'].includes(app) ||
    !['win32', 'linux', 'linux-deb', 'darwin'].includes(platform) ||
    !file
  ) {
    throw new Error(
      'Usage: node scripts/update-sign.mjs sign <desktop|calendar> <win32|linux|linux-deb|darwin> <feed.yml>',
    );
  }
  const field = signatureField(platform);
  const yml = readFileSync(file, 'utf8').replace(new RegExp(`^${field}:.*\\n?`, 'm'), '');
  const { version, sha512 } = platform === 'linux-deb' ? debFields(yml) : feedFields(yml);
  const key = privateKey();
  const message = updateMessage(app, platform, version, sha512);
  const signature = sign(null, message, key);
  if (!verify(null, message, createPublicKey(key), signature))
    throw new Error('The signature does not check out');
  writeFileSync(file, `${yml.replace(/\n*$/, '\n')}${field}: ${signature.toString('base64')}\n`);
  console.log(`${file}: signed ${app} ${platform} ${version}`);
} else {
  console.error(
    'Usage: node scripts/update-sign.mjs keypair | public | sign <app> <platform> <feed.yml>',
  );
  process.exit(2);
}
