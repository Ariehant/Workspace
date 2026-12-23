# Workspace secure core

The part of Workspace that makes it **more secure, encrypted and memory safe**, written in
Rust, Go and (where speed demands it) C/C++. It was built on a branch of its own and merged
into main here, with its history. The TypeScript app calls it through `packages/native`:
napi-rs in the desktop and hub, WASM on the server and in the browser, and as a process (the
SSH gateway). The app still runs when it isn't built.

- [Threat model](../docs/native/threat-model.md): who this defends against, and what it doesn't promise.
- [E2E design](../docs/native/e2e-design.md): keys, envelopes, updates, files, epochs.

## Status

| Part | Language | What it is | State |
| --- | --- | --- | --- |
| `crates/ws-proto` | Rust, no `unsafe` | Sync protocol v9 (and v8 `access`), byte-for-byte with main's `packages/sync` | ✅ vectors from the TS encoder, property tests, 2 fuzz targets |
| `crates/ws-crypto` | Rust, no `unsafe` | E2E: device keys, scope keys and epochs, HPKE envelopes, signed sealed updates, STREAM files, Argon2id lock, recovery key | ✅ RFC 9180 and RFC 8032 known-answer tests, tamper tests, blind-server round trip |
| `crates/ws-store` | Rust + SQLCipher | Encrypted `workspace.db` (updates, outbox, settings, versions) and attachments; key vault with machine / passphrase / recovery slots, rekey, wipe after N failures | ✅ no-plaintext-on-disk, tamper and `kill -9` crash tests |
| `fast/` + `crates/ws-fast` | C++20 (hardened) + Rust | FastCDC content-defined chunking, with a pure-Rust twin | ✅ ASan/UBSan, libFuzzer, clang-tidy, C++ ≡ Rust property tests; Rust is the default (see below) |
| `crates/ws-sync` | Rust, no `unsafe` | The sync hub of main's `packages/sync` (`SyncHub`), over plain Yjs or sealed updates for a blind server; a bounded Yjs update validator in front of `yrs` | ✅ 17 hub tests, Yjs vectors from main's `yjs` (3,500 cases), a fuzz target; blind-server policy |
| `crates/ws-hub` | Rust, no `unsafe` | The local hub as a daemon on 127.0.0.1 (axum): sync, attachments, `hub.json`/`hub.lock`, idle exit; its log and attachments in the encrypted store | ✅ token + `Host` checks, encryption-at-rest and shutdown tests; E2E "Sync now" through a blind server, with removal, forgery and bad-Yjs tests |
| `go/sshgate` | Go | The SSH gateway and VPS relay on `x/crypto/ssh`, as an unprivileged process; asks the server about keys and invites over a MACed Unix-socket API | ✅ refusals (shell, exec, other destinations, reverse forwards), invite once, revocation cuts tunnels, rate limits; real OpenSSH `sshd` as the VPS and `ssh` as a client |
| `crates/ws-ffi` | Rust → C ABI | One header, `include/ws.h` (cbindgen): devices, scope keys, keyrings, envelopes, sealed updates, bundles, protocol checks; opaque handles, zeroized buffers, status codes, no unwinding into C | ✅ ABI tests under Miri; C11, C++20 (gcc, clang) under ASan + UBSan; header checked current in CI |
| `go/wsffi` | Go (cgo) | ws.h for Go, with locks so a closed handle is never passed to Rust | ✅ `-race` tests incl. concurrent close |
| `crates/ws-node` | Rust (napi-rs) | The same crypto as a Node addon, how the desktop and hub would load it | ✅ Node tests |
| `crates/ws-wasm` | Rust (wasm-bindgen) | The same crypto and protocol checks for the web app (~330 KB) | ✅ Node tests of the WASM build |

## Build and test

You need Rust 1.88 or newer (stable), plus nightly for Miri and fuzzing.

```sh
cargo test --workspace                       # everything
cargo clippy --workspace --all-targets -- -D warnings
cargo deny check                             # advisories, licences, sources

cargo +nightly miri test -p ws-proto --lib   # undefined-behaviour check
cd crates/ws-proto/fuzz && cargo +nightly fuzz run decode_client corpus/decode_client seeds/decode_client
cd crates/ws-sync/fuzz && cargo +nightly fuzz run yjs_update corpus/yjs_update seeds/yjs_update -- -rss_limit_mb=1024
```

Run the hub (the machine secret, 64 hex characters, comes on stdin; the app gets it from the
OS keyring):

```sh
cargo run -p ws-hub --release -- --dir /tmp/hub --port 0 < secret.hex
```

The SSH gateway is a Go module (Go 1.26 or newer; the relay tests use OpenSSH's `sshd` and
`ssh` when installed):

```sh
cd go/sshgate
go vet ./... && go test -race ./...
go run honnef.co/go/tools/cmd/staticcheck@v0.8.2 ./...
go run golang.org/x/vuln/cmd/govulncheck@v1.11.0 ./...
go build ./cmd/sshgate   # then: sshgate --listen :2222 --host-key … --upstream 127.0.0.1:PORT --auth-socket … < secret.hex
```

The C ABI and its callers (`cbindgen 0.29.4` and `wasm-bindgen-cli 0.2.130` from `cargo
install`):

```sh
cd crates/ws-ffi && cbindgen --config cbindgen.toml --output include/ws.h && cd ../..
cargo build -p ws-ffi && g++ -std=c++20 -fsanitize=address,undefined -I crates/ws-ffi/include \
  crates/ws-ffi/examples/cpp/roundtrip.cpp target/debug/libws_ffi.a -lpthread -ldl -lm && ./a.out
cargo build -p ws-ffi --release && (cd go/wsffi && go test -race ./...)
cargo build -p ws-node --release && cp target/release/libws_node.so target/release/ws_node.node
WS_NODE_ADDON=target/release/ws_node.node node --test crates/ws-node/test/*.test.mjs
cargo build -p ws-wasm --target wasm32-unknown-unknown --release
wasm-bindgen --target nodejs --out-dir target/ws-wasm-pkg target/wasm32-unknown-unknown/release/ws_wasm.wasm
echo '{"type":"commonjs"}' > target/ws-wasm-pkg/package.json   # main's root package.json is ESM
WS_WASM_PKG=target/ws-wasm-pkg node --test crates/ws-wasm/test/*.test.mjs
```

The C/C++ side builds with CMake presets (`release` clang, `gcc`, `sanitize` ASan+UBSan,
`fuzz` libFuzzer):

```sh
cd fast && cmake --preset sanitize && cmake --build --preset sanitize && ctest --preset sanitize
cmake --preset fuzz && cmake --build --preset fuzz && ./build/fuzz/fastcdc_fuzz -max_total_time=60
cargo test -p ws-fast --features cpp        # the C++ backend must match the Rust one
cargo bench -p ws-fast --features cpp       # C++ vs Rust
```

The protocol vectors come from main's TypeScript codec, and the Yjs update vectors from the
`yjs` main uses (honest updates plus thousands of mutations, each marked with whether Yjs reads
it). To regenerate them:

```sh
node --experimental-transform-types tools/gen-vectors.mjs ..
node tools/gen-yjs-vectors.mjs ..   # needs the repo's node_modules (pnpm install)
```

CI (`.github/workflows/native.yml`) runs all of the above when `native/` or `packages/native`
changes, and Miri and fuzzing weekly (`native-deep.yml`). It also checks that the vectors here
still match what `packages/sync` makes in the same commit, so a protocol change there that
isn't made here too fails the pull request.

## C/C++ vs Rust: benchmarks

The plan was to keep a C/C++ path only where it clearly beats Rust. The numbers so far:

| Work | C/C++ | Pure Rust | Kept as default |
| --- | --- | --- | --- |
| FastCDC, 16 MiB of random bytes, 8 KiB average chunks | 1.43 GiB/s (`fast/src/fastcdc.cpp`, clang -O3) | **1.57 GiB/s** (`ws_fast::reference`) | Rust |

(`cargo bench -p ws-fast --features cpp`, one core of a 2.1 GHz Xeon. The loop is one
dependent shift-add per byte, so neither language has room to pull ahead.) The C++ code stays,
fuzzed and sanitized, behind the `cpp` feature: it is the reference for C/C++ callers of the
coming C ABI, and CI checks it still cuts exactly where Rust does.

Two other C candidates from the plan were not added:

- **zstd** is already C: `ws-store` uses it through `zstd-sys`'s vendored, upstream sources.
- **BLAKE3**: the `blake3` crate already ships the official SIMD (SSE4.1, AVX2, AVX-512, NEON)
  kernels, so a separate C build would only add a second copy.

## Rules for code in native/

- No `unsafe` outside `ws-ffi` (all pointer access in its `src/raw.rs`) and `ws-fast`'s `cpp`
  feature. Each other crate says `#![forbid(unsafe_code)]`, and every `unsafe` block that is
  allowed has a `// SAFETY:` note. `ws-node` and `ws-wasm` have none of their own; their
  binding macros generate the glue (CI greps their sources).
- Decoders never panic and never trust a length: clippy denies `unwrap`, `expect`, indexing and
  unchecked arithmetic in library code. Release builds keep overflow checks on and abort on
  panic.
- Use only well-reviewed cryptography crates (RustCrypto, dalek, hpke), with no home-made
  primitives. Every format has a version byte.
- Secrets are zeroized on drop and never printed by `Debug`.
- C/C++ is built with `-Wall -Wextra -Wpedantic -Wconversion -Werror -fstack-protector-strong
  -fstack-clash-protection -D_FORTIFY_SOURCE=3 -Wl,-z,relro,-z,now -ftrivial-auto-var-init=zero
  -fcf-protection`, runs under ASan and UBSan in CI, passes clang-tidy, and has a libFuzzer
  target per module.

## Licence

AGPL-3.0-or-later, like Workspace.
