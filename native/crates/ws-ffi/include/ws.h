/*
 * ws.h: Workspace's E2E crypto and protocol checks, as a C ABI (crates/ws-ffi).
 * Made by cbindgen from the Rust source; don't edit by hand.
 *
 * Handles are opaque and freed with their _free function. Inputs are pointer + length
 * (strings UTF-8, not NUL-terminated). WsBuffer outputs are freed with ws_buffer_free,
 * which zeroizes them. Every function returns a WsStatus; nothing unwinds into C.
 */

#ifndef WORKSPACE_WS_H
#define WORKSPACE_WS_H

#include <stddef.h>
#include <stdint.h>

// The ABI's version: bumped whenever a function or type in `ws.h` changes incompatibly.
#define WS_ABI_VERSION 1

// The longest workspace, doc or scope id, in bytes.
#define WS_MAX_ID_BYTES 512

// A device's public keys: Ed25519 (signing) then X25519 (receiving scope keys).
#define WS_DEVICE_PUBLIC_BYTES 64

// A device's secret (to keep it, wrapped, between runs).
#define WS_DEVICE_SECRET_BYTES 64

// What a call came to.
typedef enum {
  WS_STATUS_OK = 0,
  // A pointer that must not be NULL was, or isn't aligned for its type.
  WS_STATUS_NULL = 1,
  // A string isn't UTF-8.
  WS_STATUS_UTF8 = 2,
  // Bytes that aren't the expected format.
  WS_STATUS_MALFORMED = 3,
  // A format version this build doesn't know.
  WS_STATUS_UNSUPPORTED = 4,
  // Decryption failed: wrong key, or the bytes or their context were changed.
  WS_STATUS_DECRYPT = 5,
  // A signature doesn't match.
  WS_STATUS_BAD_SIGNATURE = 6,
  // Sealed for another device, scope, epoch, workspace or doc.
  WS_STATUS_WRONG_CONTEXT = 7,
  // No key for this scope and epoch.
  WS_STATUS_NO_KEY = 8,
  // Too large for the format or the protocol.
  WS_STATUS_TOO_LARGE = 9,
  // The system's random source failed.
  WS_STATUS_RANDOM = 10,
  // An index or length out of range.
  WS_STATUS_OUT_OF_RANGE = 11,
  // Something inside went wrong that the caller can't fix.
  WS_STATUS_INTERNAL = 12,
  // A bug: a panic was caught.
  WS_STATUS_PANIC = 13,
} WsStatus;

// A device's keys (secret). Opaque.
typedef struct WsDevice WsDevice;

// The scope keys a device holds (secret). Opaque.
typedef struct WsKeyring WsKeyring;

// One scope's key in one epoch (secret). Opaque.
typedef struct WsScopeKey WsScopeKey;

// Bytes the library made; free with `ws_buffer_free`. Empty is `{NULL, 0}`.
typedef struct {
  uint8_t *data;
  size_t len;
} WsBuffer;

// The outside of a sealed update.
typedef struct {
  uint32_t epoch;
  // The Ed25519 key of the device that wrote it.
  uint8_t author[32];
  // The scope id, UTF-8, `scope_len` bytes (not NUL-terminated).
  size_t scope_len;
  uint8_t scope[WS_MAX_ID_BYTES];
} WsHeader;

#ifdef __cplusplus
extern "C" {
#endif // __cplusplus

// The library's version, e.g. "0.1.0" (NUL-terminated, static).
const char *ws_version(void);

// `WS_ABI_VERSION` as the library was built; check it equals the header's.
uint32_t ws_abi_version(void);

// What a status code means, in English (NUL-terminated, static). Takes the code as an int,
// so any value is safe to pass.
const char *ws_status_message(int32_t status);

// Zeroizes and frees a buffer the library filled, leaving it `{NULL, 0}`. NULL is fine.
//
// # Safety
// `buf` is NULL or a `WsBuffer` this library filled and the caller hasn't changed.
void ws_buffer_free(WsBuffer *buf);

// A new device with fresh keys.
//
// # Safety
// `out` points to a writable `WsDevice *`.
WsStatus ws_device_generate(WsDevice **out);

// A device from the 64-byte secret `ws_device_secret` gave.
//
// # Safety
// `secret` points to `len` readable bytes; `out` to a writable `WsDevice *`.
WsStatus ws_device_from_secret(const uint8_t *secret, size_t len, WsDevice **out);

// The device's 64-byte secret, to keep (wrapped) between runs. Free it with
// `ws_buffer_free`, which zeroizes it.
//
// # Safety
// `device` is a live `WsDevice`; `out` a writable `WsBuffer`.
WsStatus ws_device_secret(const WsDevice *device, WsBuffer *out);

// The device's public keys (`WS_DEVICE_PUBLIC_BYTES` bytes): what others seal to.
//
// # Safety
// `device` is a live `WsDevice`; `out` points to 64 writable bytes.
WsStatus ws_device_public(const WsDevice *device, uint8_t *out);

// Frees a device, zeroizing its keys. NULL is fine.
//
// # Safety
// `device` is NULL or a live `WsDevice`, not used again.
void ws_device_free(WsDevice *device);

// A device's 32-byte fingerprint from its public keys (checked to be valid keys).
//
// # Safety
// `public` points to 64 readable bytes; `out` to 32 writable ones.
WsStatus ws_public_fingerprint(const uint8_t *public_, uint8_t *out);

// The safety code two people compare for a device (12 groups of 5 digits), as UTF-8.
//
// # Safety
// `public` points to 64 readable bytes; `out` is a writable `WsBuffer`.
WsStatus ws_public_safety_code(const uint8_t *public_, WsBuffer *out);

// A fresh key for `scope` in `epoch` (0 for a new scope).
//
// # Safety
// `scope` points to `scope_len` readable bytes; `out` to a writable `WsScopeKey *`.
WsStatus ws_scope_key_generate(const uint8_t *scope,
                               size_t scope_len,
                               uint32_t epoch,
                               WsScopeKey **out);

// The next epoch's key (fresh, not derived from this one), for after someone lost access.
//
// # Safety
// `key` is a live `WsScopeKey`; `out` a writable `WsScopeKey *`.
WsStatus ws_scope_key_rotate(const WsScopeKey *key, WsScopeKey **out);

// A key's epoch.
//
// # Safety
// `key` is a live `WsScopeKey`; `out` a writable `uint32_t`.
WsStatus ws_scope_key_epoch(const WsScopeKey *key, uint32_t *out);

// Frees a key, zeroizing it. NULL is fine.
//
// # Safety
// `key` is NULL or a live `WsScopeKey`, not used again.
void ws_scope_key_free(WsScopeKey *key);

// An empty keyring.
//
// # Safety
// `out` points to a writable `WsKeyring *`.
WsStatus ws_keyring_new(WsKeyring **out);

// Adds a copy of `key` (the caller still frees its own).
//
// # Safety
// `ring` is a live `WsKeyring` no one else uses meanwhile; `key` a live `WsScopeKey`.
WsStatus ws_keyring_insert(WsKeyring *ring, const WsScopeKey *key);

// Frees a keyring, zeroizing its keys. NULL is fine.
//
// # Safety
// `ring` is NULL or a live `WsKeyring`, not used again.
void ws_keyring_free(WsKeyring *ring);

// Seals `key` to the device with public keys `recipient` (64 bytes), signed by `sender`.
//
// # Safety
// Live handles; `recipient` points to 64 readable bytes; `out` is a writable `WsBuffer`.
WsStatus ws_envelope_seal(const WsDevice *sender,
                          const uint8_t *recipient,
                          const WsScopeKey *key,
                          WsBuffer *out);

// Opens an envelope meant for `me`: the scope key, and the Ed25519 key of the device that
// sealed it (`sender_out`, 32 bytes; NULL if not wanted). The caller checks that sender is
// one it trusts to hand out this scope's keys.
//
// # Safety
// `me` is a live `WsDevice`; `bytes` points to `len` readable bytes; `key_out` to a
// writable `WsScopeKey *`; `sender_out` is NULL or 32 writable bytes.
WsStatus ws_envelope_open(const WsDevice *me,
                          const uint8_t *bytes,
                          size_t len,
                          WsScopeKey **key_out,
                          uint8_t *sender_out);

// Seals a Yjs update for `doc` in `workspace` under `key`, signed by `author`.
//
// # Safety
// Live handles; each pointer/length pair readable; `out` a writable `WsBuffer`.
WsStatus ws_update_seal(const WsDevice *author,
                        const WsScopeKey *key,
                        const uint8_t *workspace,
                        size_t workspace_len,
                        const uint8_t *doc,
                        size_t doc_len,
                        const uint8_t *update,
                        size_t update_len,
                        WsBuffer *out);

// Checks a sealed update's signature for `doc` in `workspace` without any key (what a
// server or a keyless relay can do), and reads its outside into `header_out` (NULL if not
// wanted). The caller still checks the author may write the doc.
//
// # Safety
// Readable pairs; `header_out` NULL or a writable `WsHeader`.
WsStatus ws_update_verify(const uint8_t *workspace,
                          size_t workspace_len,
                          const uint8_t *doc,
                          size_t doc_len,
                          const uint8_t *bytes,
                          size_t len,
                          WsHeader *header_out);

// Checks the signature, then decrypts with the keyring's key for the update's scope and
// epoch: the Yjs update into `update_out`, its outside into `header_out` (NULL if not
// wanted).
//
// # Safety
// `ring` a live `WsKeyring`; readable pairs; `header_out` NULL or writable; `update_out` a
// writable `WsBuffer`.
WsStatus ws_update_open(const WsKeyring *ring,
                        const uint8_t *workspace,
                        size_t workspace_len,
                        const uint8_t *doc,
                        size_t doc_len,
                        const uint8_t *bytes,
                        size_t len,
                        WsHeader *header_out,
                        WsBuffer *update_out);

// How many sealed updates `bytes` holds: a bundle's count, or 1 for a single sealed update.
// Each item is checked to parse, not verified.
//
// # Safety
// `bytes` points to `len` readable bytes; `out` to a writable `size_t`.
WsStatus ws_bundle_count(const uint8_t *bytes, size_t len, size_t *out);

// The `index`th sealed update in `bytes`, as a pointer into `bytes` itself (valid as long as
// `bytes` is) and its length.
//
// # Safety
// `bytes` points to `len` readable bytes; `item_out` and `item_len_out` are writable.
WsStatus ws_bundle_item(const uint8_t *bytes,
                        size_t len,
                        size_t index,
                        const uint8_t **item_out,
                        size_t *item_len_out);

// Whether `bytes` is one valid client → server sync message (protocol v8, within its limits).
//
// # Safety
// `bytes` points to `len` readable bytes.
WsStatus ws_proto_check_client(const uint8_t *bytes, size_t len);

// Whether `bytes` is one valid server → client sync message.
//
// # Safety
// `bytes` points to `len` readable bytes.
WsStatus ws_proto_check_server(const uint8_t *bytes, size_t len);

#ifdef __cplusplus
}  // extern "C"
#endif  // __cplusplus

#endif  /* WORKSPACE_WS_H */
