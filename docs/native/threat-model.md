# Threat model

What the secure core defends against, what each part promises, and what it does not. The parts
are on this branch; none of them is in the app yet (see the README's status table).

## What we protect

- **Content**: pages, databases, comments (Yjs updates) and attachments.
- **Keys**: each device's own keys, and the scope keys that open content.
- **Integrity**: who wrote what, and that nothing was changed, moved, dropped or replayed into
  another doc.

## Who we defend against

| Adversary | Today on main | With the secure core |
| --- | --- | --- |
| **A curious or compromised server** (or whoever holds its disk, backups, or S3 bucket) | Reads every page and file. | In an encrypted scope it stores ciphertext, key envelopes and signatures. It can't read content and can't forge or move an update (a signature check fails). |
| **The VPS relay** | Sees only SSH-encrypted bytes. | Same, plus the content inside is E2E-encrypted. |
| **A stolen laptop, powered off** | `workspace.db` and attachments are plaintext on disk. | ✅ `ws-store`: the database (SQLCipher, AES-256 pages with HMAC, WAL included) and attachments (STREAM, a key per file, random names) are encrypted. One random database key sits in `store.key`, wrapped by a machine secret (OS keyring / `safeStorage`), the app lock passphrase (Argon2id) and the recovery key. Optional wipe after N failed unlocks. |
| **A stolen laptop, unlocked and running** | Everything. | Still everything the app has open; the lock should close keys after idle time (the hub, Phase 3). Out of scope beyond that. |
| **A removed member** | Loses server access; keeps their local copy. | Same, and after the new epoch they can't read anything written later, even with a copy of the server's data. |
| **A malicious member** | Can do whatever their role allows. | Same. They can't pose as another member's device (updates are signed). |
| **A malicious peer sending crafted bytes** (to the server, hub or desktop) | Parsed in JavaScript (memory safe, but a crash or a bug in limits takes the process down). | Parsed in Rust with no `unsafe`: every length checked, nothing reserved from a claimed count, fuzzed in CI. |

## What each part promises

- **ws-proto** decodes any bytes without panicking or allocating more than the bytes it was
  given. It accepts exactly what the TypeScript decoder accepts, except integers past 2^53 − 1
  (which JavaScript can't hold exactly). The vectors in `testdata/proto` come from main's
  encoder and are checked in CI.
- **ws-crypto**:
  - An update opens only with the right scope key, for the workspace and doc it was sealed for,
    with its author's signature intact. Any changed bit, cut or extension is refused.
  - A key envelope opens only on the device it names, and says which device made it.
  - A file opens only whole: chunks can't be dropped, reordered or added.
  - The passphrase lock can't be weakened by editing its stored settings, and refuses settings
    that would make unlocking hang.
  - Secrets are zeroized when dropped and never printed by `Debug`.
- **ws-store**:
  - Nothing in `workspace.db`, its WAL or `files/` is readable without the database key
    (tested by searching the files for a known marker).
  - A wrong key, a changed byte in the key file, or a changed or cut attachment is refused.
  - A crash at any point (tested with `kill -9` mid-write) leaves a database that passes
    `integrity_check`, with every update and its outbox entry written together or not at all.
  - Rekeying changes the database key and rewraps it in every slot.
- **ws-sync** checks every Yjs update before `yrs` sees it, with a validator that reads a strict
  subset of what Yjs reads and has a budget (1,000,000 structs and delete ranges, 128 levels of
  nesting). That matters because `yrs` is not safe on hostile bytes on its own (found by
  measuring and fuzzing `yrs` 0.28):
  - 25 crafted bytes make it allocate about 260 MB;
  - honest-looking updates cost it about 25 bytes per struct to decode and 90 to merge;
  - clocks past `u32::MAX`, XML hooks, GC structs with flag bits and Yjs 12's JSON content
    make it panic, misread the bytes or write updates Yjs refuses.

  Those are refused, and every merge is checked again before it is stored. A sealed (blind)
  hub never parses Yjs at all: it checks only the envelope framing.
- **ws-hub** answers only on 127.0.0.1, only with the token from `hub.json` (0600, compared
  in constant time) and only for a `Host` of 127.0.0.1 or localhost at its port, so neither
  another user nor a web page (DNS rebinding) can talk to it. Its update log, doc scopes and
  attachments are in the encrypted store; attachments are encrypted as they arrive, so no
  plaintext copy touches the disk. One hub per folder, by an OS file lock that a crashed hub
  can't leave held.
- **The hub's sync with a server** sends only sealed updates and opens only updates sealed
  by someone holding the scope key; even those must pass the Yjs validator, so a malicious
  member can't crash or bloat other members' hubs through the server. The server can refuse
  forged pushes and pushes from removed devices (old epoch) without reading anything. The
  token goes only to a server on the same computer until the link has TLS.
- **go/sshgate** (the SSH gateway and VPS relay, as their own unprivileged process) lets a
  connection do one thing: open a forward to the destination `workspace`, which goes to the
  server's loopback HTTP port. Shells, commands, subsystems, other destinations, Unix sockets
  and reverse forwards are all refused, and every request inside still needs the person's
  sign-in. It signs in registered keys (ed25519, ECDSA, RSA of 2048 bits or more; no SHA-1
  signatures) of people still allowed in, checked only after the signature, and invite tokens
  for user `invite`, one connection per invite at a time, for 15 minutes at most. Ten failed
  sign-ins in ten minutes make an address wait, and an address may hold only ten connections
  that haven't signed in, each for 30 seconds. Revoking a key, a person or an invite closes
  their connections and the forwards inside them at once, and every connection is checked
  again each minute. Who signed in is read from the permissions the SSH library kept for the
  key that actually succeeded, not from the last key the client asked about. The host key is
  ed25519, made once at 0600 and refused if anyone else may read it, and teammates pin it from
  the invite code. The gateway never sees the database: it asks the server over a Unix socket,
  with every request and answer (and every revocation event) MACed with a shared secret that
  is never sent, so a local process that reaches or squats the socket can neither ask nor
  answer for the other side, and replays are refused. Invites are looked up by the SHA-256 of
  their token; the token stays in the gateway. The relay pins the VPS's host key before
  offering its key; on the VPS both keys are `restrict`ed to one loopback port, so the VPS
  passes along only ciphertext and can't sign anyone in. Tested against OpenSSH: its `sshd`
  as the VPS (the restrictions hold) and its `ssh` client against the gateway.
- **ws-ffi and the bindings** (`ws.h`, Go, Node, WASM) hand out no raw scope keys: a scope
  key leaves only sealed in an envelope, and secrets live in opaque handles that are zeroized
  when freed, as is every buffer the library returns. Every pointer is read in one module that
  checks NULL, alignment and impossible lengths; strings must be UTF-8; nothing unwinds across
  the boundary; and Miri runs the ABI tests. What C can still do wrong (a dangling or wrongly
  typed pointer, a double free) is the caller's to avoid; the Go wrapper locks each handle so
  Go code can't, and the Node and WASM bindings check types at the boundary.
- **fast/ and ws-fast**: C/C++ is built hardened, fuzzed with libFuzzer, and run under ASan and
  UBSan in CI. Its Rust wrapper passes exact lengths and clamps what comes back, and property
  tests check it gives the same answers as the pure-Rust code. It is off by default (see the
  README's benchmarks), so the default build has no C/C++ of ours and no `unsafe`.

## What it does not promise (yet)

- **Who is a member is still the server's word.** A malicious server could add a device of its
  own to a scope, and an admin's device would hand it the key. The planned defence:
  - every member device is listed in a membership log that admin devices sign;
  - people can compare **safety codes** (`DevicePublic::safety_code`) for the devices they
    share a scope with.

  Until then, E2E protects against a server that is *read-only compromised* (a leaked backup,
  a stolen disk) better than against one that is actively malicious.
- **Metadata stays visible.** The server still sees:
  - doc ids, scope ids, sizes and timing;
  - which device wrote each update;
  - which files are the same within a scope (file ids are keyed per scope, so not across scopes).
- **No forward secrecy inside an epoch.** Anyone holding an epoch's key reads all of that
  epoch. Epochs change when someone loses access; time-based rotation can be added later.
- **Server-side features can't read encrypted scopes.** That covers search, publishing,
  AI/MCP, automations, forms, link previews and server-side compaction. So encryption is per
  scope and opt-in ("Encrypted teamspace").
- **The machine slot is as strong as the OS account.** With only the machine slot, anyone who
  can log in as the user (or read the keyring) opens the store. Turning on the app lock and
  removing the machine slot makes the passphrase the only everyday way in.
- **The failed-unlock counter lives in `store.key`.** Someone with the disk can copy the file
  and guess offline; the wipe only stops guessing through the app. Argon2id (64 MiB, 3 passes
  by default) is what slows offline guessing.
- **Wiping is best effort on SSDs.** The key file is zero-overwritten and deleted, but flash
  wear levelling can keep old blocks. Without the key the database is still unreadable, as long
  as no other slot's secret is known.
- **Side channels** are left to the libraries (RustCrypto, dalek, hpke), which aim for constant
  time; `cargo deny` fails CI on any published advisory against them.
- **Post-quantum**: envelopes use X25519 today. The format has a suite byte; adding X-Wing
  (ML-KEM-768 + X25519, already in the `hpke` crate) is a new suite, not a new format.
