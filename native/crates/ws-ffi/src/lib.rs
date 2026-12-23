//! One C ABI over Workspace's E2E crypto and protocol checks: `include/ws.h`, made by cbindgen
//! from this crate, for Go (cgo), C, C++ and anything else that speaks C.
//!
//! The rules every function keeps:
//!
//! - **Opaque handles** (`WsDevice`, `WsScopeKey`, `WsKeyring`) are made by this library and
//!   freed with their `_free` function (which takes NULL). Their secrets are zeroized when
//!   freed, and there is no function that hands out a scope key's raw bytes: they leave only
//!   sealed in an envelope.
//! - **Inputs** are a pointer and a length (strings are UTF-8, not NUL-terminated). A NULL
//!   pointer is fine when the length is 0. The library never keeps an input pointer.
//! - **Outputs** are written through out-pointers. A `WsBuffer` out-parameter is overwritten
//!   (set empty first, so it is safe to free whether the call worked or not) and freed with
//!   `ws_buffer_free`, which zeroizes it. A handle out-parameter is set to NULL first.
//! - **Errors** are `WsStatus` codes; nothing unwinds across the boundary. A panic inside is
//!   caught and becomes `WS_STATUS_PANIC` (release builds abort instead, as the workspace
//!   builds with `panic = "abort"`; either way no Rust panic crosses into C).
//! - **Threads**: handles may move between threads; a `WsKeyring` must not be changed while
//!   another thread uses it. Everything else is free of shared state.
//!
//! What can't be checked: a pointer that isn't NULL must point to what the header says, and a
//! handle must not be used after it's freed. Wrong types, lengths and alignment that can be
//! checked are.

mod exports;
mod raw;

pub use exports::*;

use ws_crypto::{DeviceKeys, Keyring, ScopeKey};

/// The ABI's version: bumped whenever a function or type in `ws.h` changes incompatibly.
pub const WS_ABI_VERSION: u32 = 1;
/// The longest workspace, doc or scope id, in bytes.
pub const WS_MAX_ID_BYTES: usize = 512;
/// A device's public keys: Ed25519 (signing) then X25519 (receiving scope keys).
pub const WS_DEVICE_PUBLIC_BYTES: usize = 64;
/// A device's secret (to keep it, wrapped, between runs).
pub const WS_DEVICE_SECRET_BYTES: usize = 64;

const _: () = assert!(WS_MAX_ID_BYTES == ws_crypto::MAX_ID_BYTES);
const _: () = assert!(WS_DEVICE_SECRET_BYTES == ws_crypto::device::DEVICE_SECRET_BYTES);

/// What a call came to.
#[repr(C)]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum WsStatus {
    Ok = 0,
    /// A pointer that must not be NULL was, or isn't aligned for its type.
    Null = 1,
    /// A string isn't UTF-8.
    Utf8 = 2,
    /// Bytes that aren't the expected format.
    Malformed = 3,
    /// A format version this build doesn't know.
    Unsupported = 4,
    /// Decryption failed: wrong key, or the bytes or their context were changed.
    Decrypt = 5,
    /// A signature doesn't match.
    BadSignature = 6,
    /// Sealed for another device, scope, epoch, workspace or doc.
    WrongContext = 7,
    /// No key for this scope and epoch.
    NoKey = 8,
    /// Too large for the format or the protocol.
    TooLarge = 9,
    /// The system's random source failed.
    Random = 10,
    /// An index or length out of range.
    OutOfRange = 11,
    /// Something inside went wrong that the caller can't fix.
    Internal = 12,
    /// A bug: a panic was caught.
    Panic = 13,
}

impl WsStatus {
    const ALL: [WsStatus; 14] = [
        WsStatus::Ok,
        WsStatus::Null,
        WsStatus::Utf8,
        WsStatus::Malformed,
        WsStatus::Unsupported,
        WsStatus::Decrypt,
        WsStatus::BadSignature,
        WsStatus::WrongContext,
        WsStatus::NoKey,
        WsStatus::TooLarge,
        WsStatus::Random,
        WsStatus::OutOfRange,
        WsStatus::Internal,
        WsStatus::Panic,
    ];

    /// The status with this code, if there is one.
    pub fn from_code(code: i32) -> Option<WsStatus> {
        WsStatus::ALL.into_iter().find(|s| *s as i32 == code)
    }
}

impl From<ws_crypto::Error> for WsStatus {
    fn from(e: ws_crypto::Error) -> Self {
        use ws_crypto::Error as E;
        match e {
            E::Random => WsStatus::Random,
            E::Malformed | E::BadRecoveryKey => WsStatus::Malformed,
            E::Unsupported => WsStatus::Unsupported,
            E::Decrypt => WsStatus::Decrypt,
            E::BadSignature => WsStatus::BadSignature,
            E::WrongContext => WsStatus::WrongContext,
            E::NoKey => WsStatus::NoKey,
            E::TooLarge => WsStatus::TooLarge,
            E::BadParams => WsStatus::OutOfRange,
            E::Io(_) => WsStatus::Internal,
        }
    }
}

/// Bytes the library made; free with `ws_buffer_free`. Empty is `{NULL, 0}`.
#[repr(C)]
#[derive(Debug)]
pub struct WsBuffer {
    pub data: *mut u8,
    pub len: usize,
}

impl WsBuffer {
    const EMPTY: WsBuffer = WsBuffer {
        data: core::ptr::null_mut(),
        len: 0,
    };
}

/// The outside of a sealed update.
#[repr(C)]
#[derive(Debug)]
pub struct WsHeader {
    pub epoch: u32,
    /// The Ed25519 key of the device that wrote it.
    pub author: [u8; 32],
    /// The scope id, UTF-8, `scope_len` bytes (not NUL-terminated).
    pub scope_len: usize,
    pub scope: [u8; WS_MAX_ID_BYTES],
}

impl WsHeader {
    fn from_header(h: &ws_crypto::update::Header) -> Result<WsHeader, WsStatus> {
        let mut scope = [0u8; WS_MAX_ID_BYTES];
        scope
            .get_mut(..h.scope.len())
            .ok_or(WsStatus::TooLarge)?
            .copy_from_slice(h.scope.as_bytes());
        Ok(WsHeader {
            epoch: h.epoch,
            author: h.author,
            scope_len: h.scope.len(),
            scope,
        })
    }
}

/// A device's keys (secret). Opaque.
pub struct WsDevice(DeviceKeys);

/// One scope's key in one epoch (secret). Opaque.
pub struct WsScopeKey(ScopeKey);

/// The scope keys a device holds (secret). Opaque.
pub struct WsKeyring(Keyring);

macro_rules! redacted_debug {
    ($($t:ty),*) => {$(
        impl core::fmt::Debug for $t {
            fn fmt(&self, f: &mut core::fmt::Formatter<'_>) -> core::fmt::Result {
                f.write_str(concat!(stringify!($t), "(…)"))
            }
        }
    )*};
}
redacted_debug!(WsDevice, WsScopeKey, WsKeyring);
