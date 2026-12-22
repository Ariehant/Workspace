//! The exported functions. Each one reads its pointers through `raw` and runs inside `guard`.
#![allow(unsafe_code)]

use core::ffi::{CStr, c_char};

use ws_crypto::{DeviceKeys, DevicePublic, Keyring, ScopeKey, envelope, update};

use crate::raw::{self, R, guard};
use crate::{
    WS_ABI_VERSION, WS_DEVICE_PUBLIC_BYTES, WsBuffer, WsDevice, WsHeader, WsKeyring, WsScopeKey,
    WsStatus,
};

const VERSION: &CStr =
    match CStr::from_bytes_with_nul(concat!(env!("CARGO_PKG_VERSION"), "\0").as_bytes()) {
        Ok(v) => v,
        Err(_) => c"unknown",
    };

/// Sets a buffer out-parameter empty, so it can be freed whatever happens next.
///
/// # Safety
/// As `raw::write`.
unsafe fn clear(out: *mut WsBuffer) -> R<()> {
    // SAFETY: passed on from the caller.
    unsafe { raw::write(out, WsBuffer::EMPTY) }
}

/// Sets a handle out-parameter to NULL.
///
/// # Safety
/// As `raw::write`.
unsafe fn clear_handle<T>(out: *mut *mut T) -> R<()> {
    // SAFETY: passed on from the caller.
    unsafe { raw::write(out, core::ptr::null_mut()) }
}

/// The library's version, e.g. "0.1.0" (NUL-terminated, static).
#[unsafe(no_mangle)]
pub extern "C" fn ws_version() -> *const c_char {
    VERSION.as_ptr()
}

/// `WS_ABI_VERSION` as the library was built; check it equals the header's.
#[unsafe(no_mangle)]
pub extern "C" fn ws_abi_version() -> u32 {
    WS_ABI_VERSION
}

/// What a status code means, in English (NUL-terminated, static). Takes the code as an int,
/// so any value is safe to pass.
#[unsafe(no_mangle)]
pub extern "C" fn ws_status_message(status: i32) -> *const c_char {
    let Some(status) = WsStatus::from_code(status) else {
        return c"unknown status".as_ptr();
    };
    let text: &CStr = match status {
        WsStatus::Ok => c"ok",
        WsStatus::Null => c"a required pointer is NULL or misaligned",
        WsStatus::Utf8 => c"a string is not UTF-8",
        WsStatus::Malformed => c"malformed data",
        WsStatus::Unsupported => c"unsupported version",
        WsStatus::Decrypt => c"could not decrypt",
        WsStatus::BadSignature => c"bad signature",
        WsStatus::WrongContext => c"sealed for another context",
        WsStatus::NoKey => c"no key for this scope and epoch",
        WsStatus::TooLarge => c"too large",
        WsStatus::Random => c"the system's random source failed",
        WsStatus::OutOfRange => c"out of range",
        WsStatus::Internal => c"internal error",
        WsStatus::Panic => c"internal error (caught a panic)",
    };
    text.as_ptr()
}

/// Zeroizes and frees a buffer the library filled, leaving it `{NULL, 0}`. NULL is fine.
///
/// # Safety
/// `buf` is NULL or a `WsBuffer` this library filled and the caller hasn't changed.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn ws_buffer_free(buf: *mut WsBuffer) {
    // SAFETY: the caller's promise, as documented.
    unsafe { raw::free_buffer(buf) }
}

// --- Devices ---------------------------------------------------------------------------

/// A new device with fresh keys.
///
/// # Safety
/// `out` points to a writable `WsDevice *`.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn ws_device_generate(out: *mut *mut WsDevice) -> WsStatus {
    guard(|| {
        // SAFETY: `out` is writable (the caller's promise).
        unsafe { clear_handle(out) }?;
        let device = WsDevice(DeviceKeys::generate()?);
        // SAFETY: as above.
        unsafe { raw::write(out, raw::into_handle(device)) }
    })
}

/// A device from the 64-byte secret `ws_device_secret` gave.
///
/// # Safety
/// `secret` points to `len` readable bytes; `out` to a writable `WsDevice *`.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn ws_device_from_secret(
    secret: *const u8,
    len: usize,
    out: *mut *mut WsDevice,
) -> WsStatus {
    guard(|| {
        // SAFETY: `out` is writable.
        unsafe { clear_handle(out) }?;
        // SAFETY: `secret` has `len` readable bytes.
        let secret = unsafe { raw::bytes(secret, len) }?;
        let device = WsDevice(DeviceKeys::from_secret_bytes(secret)?);
        // SAFETY: `out` is writable.
        unsafe { raw::write(out, raw::into_handle(device)) }
    })
}

/// The device's 64-byte secret, to keep (wrapped) between runs. Free it with
/// `ws_buffer_free`, which zeroizes it.
///
/// # Safety
/// `device` is a live `WsDevice`; `out` a writable `WsBuffer`.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn ws_device_secret(device: *const WsDevice, out: *mut WsBuffer) -> WsStatus {
    guard(|| {
        // SAFETY: `out` is writable.
        unsafe { clear(out) }?;
        // SAFETY: a live handle.
        let device = unsafe { raw::handle(device) }?;
        let secret = device.0.to_secret_bytes();
        // SAFETY: `out` is writable.
        unsafe { raw::write(out, raw::into_buffer(secret.to_vec())) }
    })
}

/// The device's public keys (`WS_DEVICE_PUBLIC_BYTES` bytes): what others seal to.
///
/// # Safety
/// `device` is a live `WsDevice`; `out` points to 64 writable bytes.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn ws_device_public(device: *const WsDevice, out: *mut u8) -> WsStatus {
    guard(|| {
        // SAFETY: a live handle.
        let device = unsafe { raw::handle(device) }?;
        let public: [u8; WS_DEVICE_PUBLIC_BYTES] = device.0.public().to_bytes();
        // SAFETY: 64 writable bytes.
        unsafe { raw::write_array(out, &public) }
    })
}

/// Frees a device, zeroizing its keys. NULL is fine.
///
/// # Safety
/// `device` is NULL or a live `WsDevice`, not used again.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn ws_device_free(device: *mut WsDevice) {
    // SAFETY: the caller's promise.
    unsafe { raw::free_handle(device) }
}

/// A device's 32-byte fingerprint from its public keys (checked to be valid keys).
///
/// # Safety
/// `public` points to 64 readable bytes; `out` to 32 writable ones.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn ws_public_fingerprint(public: *const u8, out: *mut u8) -> WsStatus {
    guard(|| {
        // SAFETY: 64 readable bytes.
        let public = unsafe { raw::array::<WS_DEVICE_PUBLIC_BYTES>(public) }?;
        let fingerprint = DevicePublic::from_bytes(public)?.fingerprint();
        // SAFETY: 32 writable bytes.
        unsafe { raw::write_array(out, &fingerprint) }
    })
}

/// The safety code two people compare for a device (12 groups of 5 digits), as UTF-8.
///
/// # Safety
/// `public` points to 64 readable bytes; `out` is a writable `WsBuffer`.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn ws_public_safety_code(public: *const u8, out: *mut WsBuffer) -> WsStatus {
    guard(|| {
        // SAFETY: `out` is writable.
        unsafe { clear(out) }?;
        // SAFETY: 64 readable bytes.
        let public = unsafe { raw::array::<WS_DEVICE_PUBLIC_BYTES>(public) }?;
        let code = DevicePublic::from_bytes(public)?.safety_code();
        // SAFETY: `out` is writable.
        unsafe { raw::write(out, raw::into_buffer(code.into_bytes())) }
    })
}

// --- Scope keys and keyrings --------------------------------------------------------------

/// A fresh key for `scope` in `epoch` (0 for a new scope).
///
/// # Safety
/// `scope` points to `scope_len` readable bytes; `out` to a writable `WsScopeKey *`.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn ws_scope_key_generate(
    scope: *const u8,
    scope_len: usize,
    epoch: u32,
    out: *mut *mut WsScopeKey,
) -> WsStatus {
    guard(|| {
        // SAFETY: `out` is writable.
        unsafe { clear_handle(out) }?;
        // SAFETY: `scope_len` readable bytes.
        let scope = unsafe { raw::text(scope, scope_len) }?;
        let key = WsScopeKey(ScopeKey::generate(scope, epoch)?);
        // SAFETY: `out` is writable.
        unsafe { raw::write(out, raw::into_handle(key)) }
    })
}

/// The next epoch's key (fresh, not derived from this one), for after someone lost access.
///
/// # Safety
/// `key` is a live `WsScopeKey`; `out` a writable `WsScopeKey *`.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn ws_scope_key_rotate(
    key: *const WsScopeKey,
    out: *mut *mut WsScopeKey,
) -> WsStatus {
    guard(|| {
        // SAFETY: `out` is writable.
        unsafe { clear_handle(out) }?;
        // SAFETY: a live handle.
        let key = unsafe { raw::handle(key) }?;
        let next = WsScopeKey(key.0.rotate()?);
        // SAFETY: `out` is writable.
        unsafe { raw::write(out, raw::into_handle(next)) }
    })
}

/// A key's epoch.
///
/// # Safety
/// `key` is a live `WsScopeKey`; `out` a writable `uint32_t`.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn ws_scope_key_epoch(key: *const WsScopeKey, out: *mut u32) -> WsStatus {
    guard(|| {
        // SAFETY: a live handle.
        let key = unsafe { raw::handle(key) }?;
        // SAFETY: `out` is writable.
        unsafe { raw::write(out, key.0.epoch()) }
    })
}

/// Frees a key, zeroizing it. NULL is fine.
///
/// # Safety
/// `key` is NULL or a live `WsScopeKey`, not used again.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn ws_scope_key_free(key: *mut WsScopeKey) {
    // SAFETY: the caller's promise.
    unsafe { raw::free_handle(key) }
}

/// An empty keyring.
///
/// # Safety
/// `out` points to a writable `WsKeyring *`.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn ws_keyring_new(out: *mut *mut WsKeyring) -> WsStatus {
    guard(|| {
        // SAFETY: `out` is writable.
        unsafe { raw::write(out, raw::into_handle(WsKeyring(Keyring::new()))) }
    })
}

/// Adds a copy of `key` (the caller still frees its own).
///
/// # Safety
/// `ring` is a live `WsKeyring` no one else uses meanwhile; `key` a live `WsScopeKey`.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn ws_keyring_insert(
    ring: *mut WsKeyring,
    key: *const WsScopeKey,
) -> WsStatus {
    guard(|| {
        // SAFETY: a live handle, ours alone for the call.
        let ring = unsafe { raw::handle_mut(ring) }?;
        // SAFETY: a live handle.
        let key = unsafe { raw::handle(key) }?;
        ring.0.insert(key.0.clone());
        Ok(())
    })
}

/// Frees a keyring, zeroizing its keys. NULL is fine.
///
/// # Safety
/// `ring` is NULL or a live `WsKeyring`, not used again.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn ws_keyring_free(ring: *mut WsKeyring) {
    // SAFETY: the caller's promise.
    unsafe { raw::free_handle(ring) }
}

// --- Envelopes ----------------------------------------------------------------------------

/// Seals `key` to the device with public keys `recipient` (64 bytes), signed by `sender`.
///
/// # Safety
/// Live handles; `recipient` points to 64 readable bytes; `out` is a writable `WsBuffer`.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn ws_envelope_seal(
    sender: *const WsDevice,
    recipient: *const u8,
    key: *const WsScopeKey,
    out: *mut WsBuffer,
) -> WsStatus {
    guard(|| {
        // SAFETY: `out` is writable.
        unsafe { clear(out) }?;
        // SAFETY: a live handle.
        let sender = unsafe { raw::handle(sender) }?;
        // SAFETY: a live handle.
        let key = unsafe { raw::handle(key) }?;
        // SAFETY: 64 readable bytes.
        let recipient = unsafe { raw::array::<WS_DEVICE_PUBLIC_BYTES>(recipient) }?;
        let sealed = envelope::seal(&sender.0, &DevicePublic::from_bytes(recipient)?, &key.0)?;
        // SAFETY: `out` is writable.
        unsafe { raw::write(out, raw::into_buffer(sealed)) }
    })
}

/// Opens an envelope meant for `me`: the scope key, and the Ed25519 key of the device that
/// sealed it (`sender_out`, 32 bytes; NULL if not wanted). The caller checks that sender is
/// one it trusts to hand out this scope's keys.
///
/// # Safety
/// `me` is a live `WsDevice`; `bytes` points to `len` readable bytes; `key_out` to a
/// writable `WsScopeKey *`; `sender_out` is NULL or 32 writable bytes.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn ws_envelope_open(
    me: *const WsDevice,
    bytes: *const u8,
    len: usize,
    key_out: *mut *mut WsScopeKey,
    sender_out: *mut u8,
) -> WsStatus {
    guard(|| {
        // SAFETY: `key_out` is writable.
        unsafe { clear_handle(key_out) }?;
        // SAFETY: a live handle.
        let me = unsafe { raw::handle(me) }?;
        // SAFETY: `len` readable bytes.
        let bytes = unsafe { raw::bytes(bytes, len) }?;
        let opened = envelope::open(&me.0, bytes)?;
        if !sender_out.is_null() {
            // SAFETY: not NULL, so 32 writable bytes (the caller's promise).
            unsafe { raw::write_array(sender_out, &opened.sender) }?;
        }
        // SAFETY: `key_out` is writable.
        unsafe { raw::write(key_out, raw::into_handle(WsScopeKey(opened.key))) }
    })
}

// --- Sealed updates -----------------------------------------------------------------------

/// Seals a Yjs update for `doc` in `workspace` under `key`, signed by `author`.
///
/// # Safety
/// Live handles; each pointer/length pair readable; `out` a writable `WsBuffer`.
#[unsafe(no_mangle)]
#[allow(clippy::too_many_arguments)]
pub unsafe extern "C" fn ws_update_seal(
    author: *const WsDevice,
    key: *const WsScopeKey,
    workspace: *const u8,
    workspace_len: usize,
    doc: *const u8,
    doc_len: usize,
    update: *const u8,
    update_len: usize,
    out: *mut WsBuffer,
) -> WsStatus {
    guard(|| {
        // SAFETY: `out` is writable.
        unsafe { clear(out) }?;
        // SAFETY: a live handle.
        let author = unsafe { raw::handle(author) }?;
        // SAFETY: a live handle.
        let key = unsafe { raw::handle(key) }?;
        // SAFETY: readable pairs.
        let workspace = unsafe { raw::text(workspace, workspace_len) }?;
        // SAFETY: readable pairs.
        let doc = unsafe { raw::text(doc, doc_len) }?;
        // SAFETY: readable pairs.
        let update = unsafe { raw::bytes(update, update_len) }?;
        let sealed = update::seal(&author.0, &key.0, workspace, doc, update)?;
        // SAFETY: `out` is writable.
        unsafe { raw::write(out, raw::into_buffer(sealed)) }
    })
}

/// Checks a sealed update's signature for `doc` in `workspace` without any key (what a
/// server or a keyless relay can do), and reads its outside into `header_out` (NULL if not
/// wanted). The caller still checks the author may write the doc.
///
/// # Safety
/// Readable pairs; `header_out` NULL or a writable `WsHeader`.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn ws_update_verify(
    workspace: *const u8,
    workspace_len: usize,
    doc: *const u8,
    doc_len: usize,
    bytes: *const u8,
    len: usize,
    header_out: *mut WsHeader,
) -> WsStatus {
    guard(|| {
        // SAFETY: readable pairs.
        let workspace = unsafe { raw::text(workspace, workspace_len) }?;
        // SAFETY: readable pairs.
        let doc = unsafe { raw::text(doc, doc_len) }?;
        // SAFETY: readable pairs.
        let bytes = unsafe { raw::bytes(bytes, len) }?;
        let header = WsHeader::from_header(&update::verify(workspace, doc, bytes)?)?;
        if !header_out.is_null() {
            // SAFETY: not NULL, so a writable WsHeader.
            unsafe { raw::write(header_out, header) }?;
        }
        Ok(())
    })
}

/// Checks the signature, then decrypts with the keyring's key for the update's scope and
/// epoch: the Yjs update into `update_out`, its outside into `header_out` (NULL if not
/// wanted).
///
/// # Safety
/// `ring` a live `WsKeyring`; readable pairs; `header_out` NULL or writable; `update_out` a
/// writable `WsBuffer`.
#[unsafe(no_mangle)]
#[allow(clippy::too_many_arguments)]
pub unsafe extern "C" fn ws_update_open(
    ring: *const WsKeyring,
    workspace: *const u8,
    workspace_len: usize,
    doc: *const u8,
    doc_len: usize,
    bytes: *const u8,
    len: usize,
    header_out: *mut WsHeader,
    update_out: *mut WsBuffer,
) -> WsStatus {
    guard(|| {
        // SAFETY: `update_out` is writable.
        unsafe { clear(update_out) }?;
        // SAFETY: a live handle.
        let ring = unsafe { raw::handle(ring) }?;
        // SAFETY: readable pairs.
        let workspace = unsafe { raw::text(workspace, workspace_len) }?;
        // SAFETY: readable pairs.
        let doc = unsafe { raw::text(doc, doc_len) }?;
        // SAFETY: readable pairs.
        let bytes = unsafe { raw::bytes(bytes, len) }?;
        let opened = update::open(&ring.0, workspace, doc, bytes)?;
        let header = WsHeader::from_header(&opened.header)?;
        if !header_out.is_null() {
            // SAFETY: not NULL, so a writable WsHeader.
            unsafe { raw::write(header_out, header) }?;
        }
        // SAFETY: `update_out` is writable.
        unsafe { raw::write(update_out, raw::into_buffer(opened.update)) }
    })
}

/// How many sealed updates `bytes` holds: a bundle's count, or 1 for a single sealed update.
/// Each item is checked to parse, not verified.
///
/// # Safety
/// `bytes` points to `len` readable bytes; `out` to a writable `size_t`.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn ws_bundle_count(
    bytes: *const u8,
    len: usize,
    out: *mut usize,
) -> WsStatus {
    guard(|| {
        // SAFETY: readable pair.
        let bytes = unsafe { raw::bytes(bytes, len) }?;
        let count = update::unbundle(bytes)?.len();
        // SAFETY: `out` is writable.
        unsafe { raw::write(out, count) }
    })
}

/// The `index`th sealed update in `bytes`, as a pointer into `bytes` itself (valid as long as
/// `bytes` is) and its length.
///
/// # Safety
/// `bytes` points to `len` readable bytes; `item_out` and `item_len_out` are writable.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn ws_bundle_item(
    bytes: *const u8,
    len: usize,
    index: usize,
    item_out: *mut *const u8,
    item_len_out: *mut usize,
) -> WsStatus {
    guard(|| {
        // SAFETY: readable pair.
        let bytes = unsafe { raw::bytes(bytes, len) }?;
        let items = update::unbundle(bytes)?;
        let item = items.get(index).ok_or(WsStatus::OutOfRange)?;
        // SAFETY: writable out-parameters.
        unsafe { raw::write(item_out, item.as_ptr()) }?;
        // SAFETY: writable out-parameters.
        unsafe { raw::write(item_len_out, item.len()) }
    })
}

// --- Protocol -----------------------------------------------------------------------------

/// Whether `bytes` is one valid client → server sync message (protocol v8, within its limits).
///
/// # Safety
/// `bytes` points to `len` readable bytes.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn ws_proto_check_client(bytes: *const u8, len: usize) -> WsStatus {
    guard(|| {
        // SAFETY: readable pair.
        let bytes = unsafe { raw::bytes(bytes, len) }?;
        ws_proto::decode_client(bytes)
            .map(|_| ())
            .map_err(|_| WsStatus::Malformed)
    })
}

/// Whether `bytes` is one valid server → client sync message.
///
/// # Safety
/// `bytes` points to `len` readable bytes.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn ws_proto_check_server(bytes: *const u8, len: usize) -> WsStatus {
    guard(|| {
        // SAFETY: readable pair.
        let bytes = unsafe { raw::bytes(bytes, len) }?;
        ws_proto::decode_server(bytes)
            .map(|_| ())
            .map_err(|_| WsStatus::Malformed)
    })
}
