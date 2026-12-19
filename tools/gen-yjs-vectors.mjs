#!/usr/bin/env node
// Makes testdata/yjs/updates.json from the Yjs that main's packages/sync uses, so the hub's
// bounded update check (crates/ws-sync/src/yjs.rs) is held to what Yjs really does.
//
//   node tools/gen-yjs-vectors.mjs /path/to/Workspace
//
// - "honest": updates Yjs itself makes, covering every struct and content kind. The Rust
//   check must accept all of them.
// - "cases": mutated and hand-made bytes, each with whether `Y.decodeUpdate` (what main's
//   server runs on every push) accepts it. The Rust check may refuse more than Yjs does, never
//   less: anything it accepts, Yjs must accept.
import { writeFileSync, mkdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = process.argv[2];
if (!root) {
  console.error('usage: gen-yjs-vectors.mjs <path to a Workspace checkout>');
  process.exit(2);
}
const require = createRequire(resolve(root, 'packages/sync/package.json'));
const Y = require('yjs');
const encoding = require('lib0/encoding');
const out = resolve(dirname(fileURLToPath(import.meta.url)), '../testdata/yjs');

const hex = (u8) => Buffer.from(u8).toString('hex');

// A fixed PRNG (xorshift32), so the file only changes when Yjs's behaviour does.
let seed = 0x5753_5956;
const rnd = () => {
  seed ^= seed << 13;
  seed >>>= 0;
  seed ^= seed >>> 17;
  seed ^= seed << 5;
  seed >>>= 0;
  return seed;
};

const docOf = (client) => {
  const doc = new Y.Doc();
  doc.clientID = client;
  return doc;
};
const full = (doc) => Y.encodeStateAsUpdate(doc);

const honest = [];
const add = (name, update) => honest.push({ name, hex: hex(update) });

{
  const doc = docOf(1);
  const t = doc.getText('t');
  t.insert(0, 'hello world');
  t.format(0, 5, { bold: true });
  t.insertEmbed(5, { image: 'x.png' });
  t.delete(6, 3);
  add('text, format, embed, delete', full(doc));
}
{
  const doc = docOf(2);
  const m = doc.getMap('m');
  m.set('null', null);
  m.set('int', 42);
  m.set('neg', -7);
  m.set('big int', 2 ** 40);
  m.set('float', 1.5);
  m.set('bigint', 2n ** 62n);
  m.set('bools', [true, false]);
  m.set('string', 'é ✓');
  m.set('object', { a: { b: [1, 'two', null] } });
  m.set('bytes', new Uint8Array([1, 2, 3]));
  m.set('undefined in array', [undefined]);
  add('map of any values and binary', full(doc));
}
{
  const doc = docOf(3);
  const m = doc.getMap('types');
  m.set('array', Y.Array.from([1, 2]));
  m.set('map', new Y.Map([['k', 'v']]));
  m.set('text', new Y.Text('nested'));
  const el = new Y.XmlElement('p');
  el.setAttribute('class', 'x');
  el.insert(0, [new Y.XmlText('inside')]);
  const frag = new Y.XmlFragment();
  m.set('element', el);
  m.set('fragment', frag);
  m.set('subdoc', new Y.Doc({ guid: 'sub-1', autoLoad: true }));
  add('nested types and a subdocument', full(doc));
}
{
  // yrs 0.28 doesn't read an XmlHook's name, so it parses what follows differently from Yjs:
  // the hub refuses hooks. Main's apps don't make them (they only skip them when reading).
  const doc = docOf(8);
  doc.getMap('m').set('hook', new Y.XmlHook('widget'));
  add('xml hook (refused)', full(doc));
}
{
  const doc = docOf(4);
  const m = doc.getMap('m');
  m.set('gone', new Y.Text('collected'));
  m.delete('gone');
  const a = doc.getArray('a');
  a.insert(0, [1, 2, 3, 4]);
  a.delete(1, 2);
  add('garbage-collected and deleted content', full(doc));
}
{
  // A client's clock with its middle missing: merging leaves a Skip.
  const doc = docOf(5);
  const t = doc.getText('t');
  t.insert(0, 'aaa');
  const first = full(doc);
  t.insert(3, 'bbb');
  const sv2 = Y.encodeStateVector(doc);
  t.insert(6, 'ccc');
  const third = Y.encodeStateAsUpdate(doc, sv2);
  add('merged with a skip', Y.mergeUpdates([first, third]));
}
{
  const a = docOf(6);
  const b = docOf(7);
  a.getText('t').insert(0, 'from a');
  b.getText('t').insert(0, 'from b');
  Y.applyUpdate(b, full(a));
  b.getText('t').insert(3, '!');
  add('two clients, origins both sides', full(b));
  add('empty doc', full(new Y.Doc()));
  add('merged updates', Y.mergeUpdates([full(a), full(b)]));
}

// Hand-made structs, in V1: [groups][structs][client][clock] info ... then a delete set.
const handmade = (write) => {
  const e = encoding.createEncoder();
  encoding.writeVarUint(e, 1);
  encoding.writeVarUint(e, 1);
  encoding.writeVarUint(e, 11);
  encoding.writeVarUint(e, 0);
  write(e);
  encoding.writeVarUint(e, 0);
  return encoding.toUint8Array(e);
};
const rootParent = (e, info) => {
  encoding.writeUint8(e, info);
  encoding.writeVarUint(e, 1);
  encoding.writeVarString(e, 'root');
};

// Legacy ContentJSON (ref 2, from Yjs before 13): Yjs still reads it, yrs 0.28 mangles it,
// so the hub's check refuses it.
add(
  'legacy JSON content (refused)',
  handmade((e) => {
    rootParent(e, 2);
    encoding.writeVarUint(e, 2);
    encoding.writeVarString(e, '{"a":[1,2]}');
    encoding.writeVarString(e, 'undefined');
  }),
);

const cases = [];
const judge = (bytes) => {
  try {
    Y.decodeUpdate(bytes);
    return true;
  } catch {
    return false;
  }
};
const addCase = (bytes, note = '') => cases.push({ hex: hex(bytes), js: judge(bytes), ...(note ? { note } : {}) });

const targeted = [
  ['skip with flag bits', handmade((e) => { encoding.writeUint8(e, 10 | 0x80); encoding.writeVarUint(e, 1); encoding.writeVarUint(e, 1); encoding.writeVarUint(e, 1); })],
  ['unknown content ref', handmade((e) => { rootParent(e, 11); encoding.writeVarUint(e, 1); })],
  ['unknown type ref', handmade((e) => { rootParent(e, 7); encoding.writeVarUint(e, 7); })],
  ['xml element type', handmade((e) => { rootParent(e, 7); encoding.writeVarUint(e, 3); encoding.writeVarString(e, 'p'); })],
  ['string not UTF-8', handmade((e) => { rootParent(e, 4); encoding.writeVarUint8Array(e, new Uint8Array([0xff, 0xfe])); })],
  ['surrogate in UTF-8', handmade((e) => { rootParent(e, 4); encoding.writeVarUint8Array(e, new Uint8Array([0xed, 0xa0, 0x80])); })],
  ['embed not JSON', handmade((e) => { rootParent(e, 5); encoding.writeVarString(e, '{bad'); })],
  ['embed JSON with lone surrogate escape', handmade((e) => { rootParent(e, 5); encoding.writeVarString(e, '"\\ud800"'); })],
  ['format', handmade((e) => { rootParent(e, 6); encoding.writeVarString(e, 'bold'); encoding.writeVarString(e, 'true'); })],
  ['empty legacy JSON (yrs re-encodes it as [""])', handmade((e) => { rootParent(e, 2); encoding.writeVarUint(e, 0); })],
  ['JSON content not JSON', handmade((e) => { rootParent(e, 2); encoding.writeVarUint(e, 1); encoding.writeVarString(e, 'nope'); })],
  ['any with unknown tag', handmade((e) => { rootParent(e, 8); encoding.writeVarUint(e, 1); encoding.writeUint8(e, 115); })],
  ['any nested 200 deep', handmade((e) => { rootParent(e, 8); encoding.writeVarUint(e, 1); for (let i = 0; i < 200; i++) { encoding.writeUint8(e, 117); encoding.writeVarUint(e, 1); } encoding.writeUint8(e, 126); })],
  ['subdoc with null options', handmade((e) => { rootParent(e, 9); encoding.writeVarString(e, 'g'); encoding.writeUint8(e, 126); })],
  ['subdoc with options', handmade((e) => { rootParent(e, 9); encoding.writeVarString(e, 'g'); encoding.writeUint8(e, 118); encoding.writeVarUint(e, 0); })],
  ['parent sub key', handmade((e) => { rootParent(e, 4 | 0x20); encoding.writeVarString(e, 'key'); encoding.writeVarString(e, 'v'); })],
  ['parent by id', handmade((e) => { encoding.writeUint8(e, 4); encoding.writeVarUint(e, 0); encoding.writeVarUint(e, 3); encoding.writeVarUint(e, 4); encoding.writeVarString(e, 'v'); })],
  ['gc with flag bits', handmade((e) => { encoding.writeUint8(e, 0xe0); encoding.writeVarUint(e, 5); })],
  ['huge struct count', new Uint8Array([0x01, 0xc3, 0xc6, 0xdd, 0x68, 0x44, 0x5e, 0xa8, 0xf7])],
  ['empty', new Uint8Array([])],
  ['trailing bytes after the delete set', new Uint8Array([0, 0, 1, 2, 3])],
];
for (const [note, bytes] of targeted) addCase(bytes, note);

// Mutations of every honest update, and random bytes.
for (const { hex: h } of honest) {
  const base = new Uint8Array(Buffer.from(h, 'hex'));
  for (let i = 0; i < 300; i++) {
    let b = Uint8Array.from(base);
    switch (rnd() % 5) {
      case 0: // flip a few bytes
        for (let k = 0; k <= rnd() % 3; k++) if (b.length) b[rnd() % b.length] = rnd() & 0xff;
        break;
      case 1: // cut
        b = b.slice(0, b.length ? rnd() % b.length : 0);
        break;
      case 2: { // insert
        const at = b.length ? rnd() % b.length : 0;
        b = Uint8Array.from([...b.slice(0, at), rnd() & 0xff, ...b.slice(at)]);
        break;
      }
      case 3: { // remove
        const at = b.length ? rnd() % b.length : 0;
        b = Uint8Array.from([...b.slice(0, at), ...b.slice(at + 1)]);
        break;
      }
      default: // one bit
        if (b.length) b[rnd() % b.length] ^= 1 << (rnd() % 8);
    }
    addCase(b);
  }
}
for (let i = 0; i < 500; i++) {
  addCase(Uint8Array.from({ length: rnd() % 24 }, () => rnd() & 0xff));
}

mkdirSync(out, { recursive: true });
writeFileSync(
  resolve(out, 'updates.json'),
  `${JSON.stringify({ yjs: require('yjs/package.json').version, honest, cases }, null, 1)}\n`,
);
const accepted = cases.filter((c) => c.js).length;
console.log(`${honest.length} honest updates, ${cases.length} cases (${accepted} accepted by Yjs)`);
