# End-to-end encryption design

How `crates/ws-crypto` encrypts Workspace content so the server only stores what it can't read.
The byte layouts are in each module's docs. Every format starts with a version byte, so it can
change without guessing.

## Keys

```
device (one per install)
├── Ed25519 signing key ─────────── signs updates and envelopes
└── X25519 key (HPKE DHKEM) ─────── receives scope keys

scope key (one per scope and epoch, 256 random bits)
├── HKDF "update"         → XChaCha20-Poly1305 key for updates
├── HKDF "file-key-wrap"  → wraps each file's key
└── HKDF "file-id"        → keyed BLAKE3 for file ids

file key (one per attachment, 256 random bits)
└── HKDF "file-stream"    → XChaCha20-Poly1305 key for the file's chunks
```

- A device's secret is two 32-byte seeds. The X25519 key pair comes from its seed by RFC 9180
  `DeriveKeyPair`, checked against the RFC's test vector.
- At rest, the seeds are wrapped by the app lock (Argon2id: 64 MiB and 3 passes by default,
  refused below OWASP's 19 MiB and 2 passes) and by a printable recovery key: 56 characters of
  Crockford base32 with a 24-bit checksum.
- A **scope** matches the server's access model (`AccessScope` in the protocol): a teamspace,
  someone's private pages, or a shared page.
- The **epoch** goes up whenever someone loses read access. The new key is random, not derived
  from the old one, and is sealed only to the devices that still have access.

## Handing out a scope key

`envelope::seal(sender, recipient, key)` gives the key to one device with HPKE (RFC 9180 base
mode, DHKEM(X25519, HKDF-SHA256), HKDF-SHA256, ChaCha20-Poly1305).

- The header (version, suite, scope, epoch, recipient fingerprint, sender key) is the AAD.
- The sender signs the whole envelope with Ed25519.
- The server can check the signature (`envelope::verify`) but can't open the envelope.
- `envelope::open` refuses an envelope for another device and returns the sender. The caller
  checks the sender may hand out the scope's keys.

## Writing an update

`update::seal(author, scope_key, workspace, doc, yjs_update)`:

- The update is encrypted with XChaCha20-Poly1305 under the epoch's update key, with a fresh
  24-byte random nonce.
- The AAD binds the workspace id, doc id, scope, epoch and author.
- The author signs the ciphertext, together with the workspace and doc ids.

Signing the *ciphertext* matters: the server knows device public keys but not scope keys, so it
can refuse a forged or misdirected push (`update::verify`) without being able to read it. A
sealed update is at most `MAX_UPDATE_BYTES` (8 MiB), so it rides in a normal protocol v8 `push`
item, unchanged on the wire. In Phase 3 `hello` advertises `e2e: 1`.

## Attachments

- Each file gets its own random key.
- It is encrypted as a STREAM: 64 KiB chunks, nonce = random 19-byte prefix | chunk index |
  last flag. A file can be encrypted and decrypted while it streams, and dropping, reordering
  or adding chunks breaks the last chunk's tag.
- The file key is wrapped under the scope key and bound to the file id.
- The file id is keyed BLAKE3 of the plaintext under the scope's `file-id` key. The same file
  in the same scope still dedupes, but the server can't recognise a known file.

## Removing someone

1. An admin device makes epoch *n + 1* with `ScopeKey::rotate`.
2. It seals the new key to every remaining member device.
3. New updates use epoch *n + 1*. Old updates stay readable with the old keys, which members
   keep in their `Keyring`.
4. The removed member can still read what they could before, but nothing written after.

## What runs where (Phase 3 onwards)

| | Holds scope keys | Does |
| --- | --- | --- |
| Desktop / hub (Rust) | yes | seals, opens, compacts (a signed, encrypted snapshot) |
| Web app (WASM) | yes, while open | seals, opens |
| Server | no | checks signatures, stores, relays, enforces access as today |

## The hub's sync with a server (Phase 3, `ws-hub::upstream`)

"Sync now" is the replica protocol v8 that main's hub already speaks, with sealing in
between:

1. Catch up: every `updates` item the server sends is a **bundle** of sealed updates (the
   server merges a doc's rows by concatenating them: `0xB1 | count | (len | sealed)*`). The
   hub opens each with its keyring, checks the plaintext with the Yjs validator, merges what
   opened, and writes it to its log as from the server. Anything that doesn't open (forged,
   or an epoch this device has no key for) is skipped and counted as unreadable.
2. Push: rows made on this computer are sealed under the current key of the doc's scope
   (the scope the app named for it, else the default) and pushed. Rows the server refuses
   are not sent again.

The server side is `ws_sync::SyncHub` with `SealedCodec` and `blind::BlindPolicy`: it checks
framing, each part's signature for this workspace and doc, and asks its membership records
whether that device may write in that scope **at that epoch**. Requiring the current epoch is
what stops a removed member writing with the key it still has.

Tested end to end (`crates/ws-hub/tests/e2e.rs`): two hubs and a blind server; the server's
rows never contain plaintext; after a removal the removed hub can neither read new rows nor
push with the old key; a device that was never a member can do neither; a member who seals
bytes that aren't valid Yjs (including a 25-byte allocation bomb) doesn't get them past the
other hubs' validator.

Not yet: TLS for the link (so only a server on the same computer may get the token), a live
link that stays open, attachments over the link, and the `e2e` advertisement in `hello`
(which needs a protocol bump on main).
