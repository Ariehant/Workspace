#!/usr/bin/env node
// Makes testdata/proto/{client,server}.json from the TypeScript codec in a checkout of the
// main branch, so the Rust port (crates/ws-proto) is checked against the real thing.
//
//   node --experimental-transform-types tools/gen-vectors.mjs /path/to/Workspace
//
// Each "ok" vector holds a message as the TS decoder returns it (bytes as hex) and the bytes
// the TS encoder makes for it. Each "bad" vector holds bytes the TS decoder rejects and its
// error message. The Rust tests decode, re-encode and compare both ways.
import { writeFileSync, mkdirSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = process.argv[2];
if (!root) {
  console.error('usage: gen-vectors.mjs <path to a Workspace checkout>');
  process.exit(2);
}
const m = await import(pathToFileURL(resolve(root, 'packages/sync/src/messages.ts')).href);
const out = resolve(dirname(fileURLToPath(import.meta.url)), '../testdata/proto');

const hex = (u8) => Buffer.from(u8).toString('hex');
const bin = (h) => new Uint8Array(Buffer.from(h, 'hex'));
const bytes = (n, seed = 1) => Uint8Array.from({ length: n }, (_, i) => (i * 31 + seed) & 0xff);
/** JSON form: Uint8Array → hex. */
const plain = (v) =>
  v instanceof Uint8Array
    ? hex(v)
    : Array.isArray(v)
      ? v.map(plain)
      : v && typeof v === 'object'
        ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, plain(x)]))
        : v;

const MAX_SAFE = Number.MAX_SAFE_INTEGER;
const long = (n, c = 'a') => c.repeat(n);
const doc = 'b1946ac9-2f0a-4a5e-9d63-3c1f0f2a7e10';

const client = [
  { type: 'hello', protocol: 8, mode: 'replica', cursor: 0, deviceId: 'dev-1', known: [] },
  { type: 'hello', protocol: 8, mode: 'partial', cursor: 127, deviceId: '', known: ['s1', ''] },
  { type: 'hello', protocol: 8, mode: 'signal', cursor: 128, deviceId: long(128), known: [long(128)] },
  { type: 'hello', protocol: 7, mode: 'replica', cursor: MAX_SAFE, deviceId: 'ü€😀', known: ['teamspace:1', 'private:2'] },
  { type: 'hello', protocol: 99999, mode: 'replica', cursor: 2 ** 32, deviceId: '\uFEFFbom', known: [] },
  { type: 'push', items: [{ localId: 1, docId: 'workspace', update: bytes(0), scope: null }] },
  {
    type: 'push',
    items: [
      { localId: 0, docId: doc, update: bytes(300), scope: 'teamspace:1' },
      { localId: 2 ** 31, docId: long(128), update: bytes(1, 7), scope: null },
      { localId: MAX_SAFE, docId: '日本語', update: bytes(16384, 3), scope: long(128, 'z') },
    ],
  },
  { type: 'push', items: Array.from({ length: 500 }, (_, i) => ({ localId: i, docId: `d${i}`, update: bytes(i % 5), scope: null })) },
  { type: 'open', docId: doc },
  { type: 'close', docId: 'x' },
  { type: 'watch', docId: long(128) },
  { type: 'unwatch', docId: 'workspace' },
  { type: 'awareness', docId: doc, update: bytes(64 * 1024) },
  { type: 'awareness', docId: 'w', update: bytes(0) },
  { type: 'ping', docId: doc, nonce: 'n-1', manual: true },
  { type: 'ping', docId: doc, nonce: '', manual: false },
  { type: 'ping', docId: doc, nonce: long(64), manual: false },
  { type: 'pong', ticket: long(64, 't') },
  { type: 'pong', ticket: '' },
];

const server = [
  { type: 'updates', cursor: 0, items: [] },
  { type: 'updates', cursor: MAX_SAFE, items: [{ docId: doc, update: bytes(1000) }, { docId: 'w', update: bytes(0) }] },
  { type: 'caught-up', cursor: 12345678 },
  { type: 'ack', items: [] },
  { type: 'ack', items: [{ localId: 1, seq: 99, denied: false }, { localId: 2, seq: 0, denied: true }, { localId: MAX_SAFE, seq: MAX_SAFE, denied: false }] },
  { type: 'state', docId: doc, update: bytes(70_000, 5) },
  { type: 'state', docId: 'w', update: bytes(0) },
  { type: 'refused', docId: doc },
  {
    type: 'access',
    scopes: [
      { id: 'teamspace:1', kind: 'teamspace', name: 'Engineering', treeDoc: 'tree-1', parent: '', role: 'full' },
      { id: 'private:2', kind: 'private', name: 'Private', treeDoc: 'tree-2', parent: '', role: 'edit' },
      { id: 'shared:3', kind: 'shared', name: long(1000, 'é'), treeDoc: long(128), parent: 'teamspace:1', role: 'comment' },
      { id: '', kind: 'shared', name: '', treeDoc: 't', parent: long(128), role: 'view' },
      { id: 's5', kind: 'teamspace', name: 'DB', treeDoc: 't5', parent: '', role: 'content' },
      { id: 's6', kind: 'teamspace', name: 'DB2', treeDoc: 't6', parent: '', role: 'create' },
      { id: 's7', kind: 'teamspace', name: 'Sealed', treeDoc: 't7', parent: '', role: 'edit', flags: 1 },
      { id: 's8', kind: 'shared', name: 'Sealed page', treeDoc: 't8', parent: 's7', role: 'view', flags: 1 },
    ],
  },
  { type: 'access', scopes: [] },
  { type: 'backfill', items: [{ docId: doc, update: bytes(77) }] },
  { type: 'backfill', items: [] },
  { type: 'revoke', docIds: [doc, 'w'], scopes: ['teamspace:1', ''] },
  { type: 'revoke', docIds: [], scopes: [] },
  { type: 'awareness', docId: doc, update: bytes(66_000) },
  { type: 'notify', payload: JSON.stringify({ kind: 'mention', page: doc, text: 'Hi “Ada” 👋' }) },
  { type: 'notify', payload: '' },
  { type: 'pinged', docId: doc, ticket: long(64), fromId: 'user-1', fromName: long(200, 'N'), manual: true },
  { type: 'pinged', docId: 'w', ticket: '', fromId: '', fromName: '', manual: false },
  { type: 'acked', nonce: 'n-1', userId: 'user-2', name: 'Grace Hopper' },
  { type: 'error', code: long(64, 'c'), message: long(1000, 'm') },
  { type: 'error', code: 'unauthenticated', message: '' },
];

function ok(list, encode, decode) {
  return list.map((message) => {
    const wire = encode(message);
    const back = decode(wire);
    // Re-encoding the decoded form must give the same bytes (the vectors are canonical).
    if (hex(encode(back)) !== hex(wire)) throw new Error(`not canonical: ${message.type}`);
    return { message: plain(back), hex: hex(wire) };
  });
}

/** Hand-made bad messages; each must be refused by the TS decoder. */
const v = (...parts) => parts.map((p) => (typeof p === 'string' ? p : hex(p))).join('');
const str = (s) => {
  const b = new TextEncoder().encode(s);
  return v(varuint(b.length), b);
};
function varuint(n) {
  const out = [];
  while (n > 127) {
    out.push(0x80 | (n & 127));
    n = Math.floor(n / 128);
  }
  out.push(n);
  return Uint8Array.from(out);
}

const clientBad = [
  '', // nothing
  '00', // unknown type 0
  '63', // unknown type 99
  '0a00', // a server type sent by a client
  '01', // hello, truncated
  v('01', '08', '03'), // hello with unknown mode 3
  v('01', '08', '00', '00', str(long(129)), '00'), // device id too long
  v('01', '08', '00', '00', str('d'), varuint(10001)), // too many known scopes
  v('01', '08', '00', '00', str('d'), '01', str(long(129))), // known scope id too long
  v('01', '08', '00', '00', '02c328', '00'), // invalid UTF-8 in device id
  v('01', '08', '00', '00', '03eda080', '00'), // a UTF-16 surrogate in UTF-8 (CESU)
  v('01', '08', '00', '00', '02c0af', '00'), // an overlong UTF-8 form
  v('01', '08', '00', '00', str('d'), '00', 'ff'), // trailing bytes
  v('01', '08', '00', '00', str('d'), '00', '00'), // trailing zero
  v('02', '00'), // push of nothing
  v('02', varuint(501)), // push too large
  v('02', '01', '01', str(''), '00', str('')), // push to an empty doc id
  v('02', '01', '01', str('d'), varuint(8 * 1024 * 1024 + 1)), // update over the limit
  v('02', '01', '01', str('d'), '05', '0102'), // update truncated
  v('02', '02', '01', str('d'), '00', str('')), // second item missing
  v('03'), // open, truncated
  v('03', str('')), // open an empty doc id
  v('03', str(long(129))), // doc id too long
  v('03', str(long(43, '😀'))), // 43 emoji = 86 UTF-16 units: fine…
  v('04', str(long(65, '😀'))), // …65 emoji = 130 units: too long
  v('07', str('d'), varuint(64 * 1024 + 1)), // awareness over the limit
  v('08', str('d'), str(long(65)), '00'), // ping nonce too long
  v('08', str('d'), str('n')), // ping, truncated before manual
  v('09', str(long(65))), // pong ticket too long
  v('09', 'ffffffffffffffffff01'), // a varint past 2^53
  v('09', '80'), // a varint cut off
];

const serverBad = [
  '',
  '01', // a client type sent by a server
  v('0a'),
  v('0a', '00', '02', str('d'), '00'), // second update missing
  v('0a', '00', '01', str(''), '00'), // empty doc id
  v('0b'),
  v('0c', '01', '01', '01'), // ack item truncated
  v('0d', str('d'), '05', '01'), // state update truncated
  v('0e', str(long(65)), str('')), // error code too long
  v('0e', str('c'), str(long(1001))), // error message too long
  v('10', varuint(10001)), // too many scopes
  v('10', '01', str('s'), '03', str('n'), str('t'), str(''), '00'), // unknown kind
  v('10', '01', str('s'), '00', str('n'), str('t'), str(''), '06'), // unknown role
  v('10', '01', str('s'), '00', str('n'), str(''), str(''), '00'), // empty tree doc
  v('10', '01', str('s'), '00', str(long(1001)), str('t'), str(''), '00'), // name too long
  v('17', '01', str('s'), '00', str('n'), str('t'), str(''), '00', '02'), // unknown scope flag
  v('17', '01', str('s'), '00', str('n'), str('t'), str(''), '00', '8080808010'), // a flag past 2^32
  v('17', '01', str('s'), '00', str('n'), str('t'), str(''), '00'), // flags missing
  v('12', '01', str(''), '00'), // revoke an empty doc id
  v('12', '00', varuint(10001)), // revoke too many scopes
  v('14', str(long(64 * 1024 + 1))), // notify too long
  v('15', str('d'), str('t'), str('u'), str(long(201)), '00'), // pinged name too long
  v('16', str('n'), str('u'), str(long(201))), // acked name too long
  v('0b', '00', '00'), // trailing bytes
  v('63'), // unknown type
];

function bad(list, decode) {
  return list.map((h) => {
    try {
      decode(bin(h));
    } catch (error) {
      if (!(error instanceof m.ProtocolError)) throw error;
      return { hex: h, error: error.message };
    }
    return { hex: h, error: null }; // accepted (kept as a positive case)
  });
}

const limits = {
  PROTOCOL_VERSION: m.PROTOCOL_VERSION,
  OLDEST_PROTOCOL_VERSION: m.OLDEST_PROTOCOL_VERSION,
  SCOPE_ENCRYPTED: m.SCOPE_ENCRYPTED,
  MAX_CLIENT_MESSAGE_BYTES: m.MAX_CLIENT_MESSAGE_BYTES,
  MAX_UPDATE_BYTES: m.MAX_UPDATE_BYTES,
  MAX_PUSH_ITEMS: m.MAX_PUSH_ITEMS,
  MAX_DOC_ID_LENGTH: m.MAX_DOC_ID_LENGTH,
  MAX_AWARENESS_BYTES: m.MAX_AWARENESS_BYTES,
  MAX_NOTIFY_BYTES: m.MAX_NOTIFY_BYTES,
  MAX_PING_ID_LENGTH: m.MAX_PING_ID_LENGTH,
  MAX_SCOPES: m.MAX_SCOPES,
};

mkdirSync(out, { recursive: true });
const write = (name, data) => writeFileSync(resolve(out, name), JSON.stringify(data, null, 1) + '\n');
write('limits.json', limits);
write('client.json', { ok: ok(client, m.encodeClient, m.decodeClient), bad: bad(clientBad, m.decodeClient) });
// What a version 8 client gets: `access` without flags, encrypted scopes left out.
const legacy = server
  .filter((message) => message.type === 'access')
  .map((message) => {
    const wire = m.encodeServer(message, 8);
    return { message: plain(m.decodeServer(wire)), hex: hex(wire) };
  });
write('server.json', {
  ok: ok(server, m.encodeServer, m.decodeServer),
  bad: bad(serverBad, m.decodeServer),
  legacy,
});
console.log(`wrote ${out}`);
