# Workspace secure core

A separate branch for making Workspace **more secure, encrypted and memory safe**, written in
Rust, Go and (where speed demands it) C/C++. It has none of main's files or history. When a
part is ready, it is copied into main as `native/` and the TypeScript app calls it through
napi-rs (desktop, hub), WASM (web), or as a process (the SSH gateway).

- [Threat model](docs/threat-model.md): who this defends against, and what it doesn't promise.
- [E2E design](docs/e2e-design.md): keys, envelopes, updates, files, epochs.

## Status

| Part | Language | What it is | State |
| --- | --- | --- | --- |
| `crates/ws-proto` | Rust, no `unsafe` | Sync protocol v8, byte-for-byte with main's `packages/sync` | ✅ vectors from the TS encoder, property tests, 2 fuzz targets |
| `crates/ws-crypto` | Rust, no `unsafe` | E2E: device keys, scope keys and epochs, HPKE envelopes, signed sealed updates, STREAM files, Argon2id lock, recovery key | ✅ RFC 9180 and RFC 8032 known-answer tests, tamper tests, blind-server round trip |
| `crates/ws-store` | Rust + SQLCipher | Encrypted `workspace.db` and attachments | Phase 2 |
| `fast/` | C/C++ (hardened) | FastCDC chunking, zstd, BLAKE3 SIMD: kept only where benchmarks win | Phase 2 |
| `crates/ws-hub` | Rust | The local hub as a memory-safe daemon, syncing sealed updates | Phase 3 |
| `go/sshgate` | Go | The SSH gateway and VPS relay on `x/crypto/ssh`, as an unprivileged process | Phase 4 |
| `crates/ws-ffi` | Rust → C ABI | One header for Go, C++, Node (napi-rs) and WASM | Phase 5 |

## Build and test

You need Rust 1.88 or newer (stable), plus nightly for Miri and fuzzing.

```sh
cargo test --workspace                       # everything
cargo clippy --workspace --all-targets -- -D warnings
cargo deny check                             # advisories, licences, sources

cargo +nightly miri test -p ws-proto --lib   # undefined-behaviour check
cd crates/ws-proto/fuzz && cargo +nightly fuzz run decode_client corpus/decode_client seeds/decode_client
```

The protocol vectors come from main's TypeScript codec. To regenerate them:

```sh
node --experimental-transform-types tools/gen-vectors.mjs /path/to/a/main/checkout
```

CI (`.github/workflows/native.yml`) runs all of the above on every push. It also checks that the
vectors here still match what main's encoder makes, so a protocol change on main shows up
as a failing check here.

## Rules for code on this branch

- No `unsafe` outside `ws-ffi` and the `fast/` bindings. Each crate says
  `#![forbid(unsafe_code)]`, and every `unsafe` block that is allowed has a `// SAFETY:` note.
- Decoders never panic and never trust a length: clippy denies `unwrap`, `expect`, indexing and
  unchecked arithmetic in library code. Release builds keep overflow checks on and abort on
  panic.
- Use only well-reviewed cryptography crates (RustCrypto, dalek, hpke), with no home-made
  primitives. Every format has a version byte.
- Secrets are zeroized on drop and never printed by `Debug`.
- C/C++ is built with `-fstack-protector-strong -D_FORTIFY_SOURCE=3 -fPIE -pie -Wl,-z,relro,-z,now
  -ftrivial-auto-var-init=zero -fcf-protection`, runs under ASan and UBSan in CI, and has a
  libFuzzer target per module.

## Licence

AGPL-3.0-or-later, like Workspace.
