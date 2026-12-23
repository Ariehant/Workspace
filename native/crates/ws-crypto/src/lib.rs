//! End-to-end encryption for Workspace.
//!
//! The pieces, from the bottom up (see `docs/e2e-design.md` for the why):
//!
//! - [`DeviceKeys`]: each device has an Ed25519 key (signing) and an X25519 key (receiving
//!   scope keys). Only their public halves ([`DevicePublic`]) leave the device.
//! - [`ScopeKey`]: one random 256-bit key per access scope (a teamspace, someone's private
//!   pages, a shared page) and *epoch*. A new epoch starts whenever someone loses access.
//! - [`envelope`]: a scope key sealed with HPKE (RFC 9180) to one member device and signed
//!   by the device that made it. The server stores envelopes but can't open them.
//! - [`update`]: a Yjs update sealed with XChaCha20-Poly1305 under the scope key, bound to
//!   its workspace, doc, scope and epoch, and signed by the device that wrote it.
//! - [`file`]: attachments in 64 KiB authenticated chunks (STREAM), each file under its own
//!   random key, which is itself wrapped under the scope key.
//! - [`lock`], [`recovery`] and [`keywrap`]: secrets at rest, wrapped by a passphrase
//!   (Argon2id), a printable recovery key, or a key the OS keyring keeps.
//!
//! Secrets are zeroized when dropped and never printed by `Debug`.

#![forbid(unsafe_code)]

use core::fmt;

mod aead;
mod bytes;
pub mod device;
pub mod envelope;
pub mod file;
pub mod keywrap;
pub mod lock;
pub mod recovery;
pub mod scope;
pub mod update;

pub use device::{DeviceKeys, DevicePublic};
pub use scope::{Keyring, ScopeKey};

/// The longest workspace, doc or scope id the formats accept, in bytes.
pub const MAX_ID_BYTES: usize = 512;

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Error {
    /// The system's random source failed.
    Random,
    /// Bytes that aren't one of our formats (cut short, bad lengths, trailing bytes).
    Malformed,
    /// A format version or suite this build doesn't know.
    Unsupported,
    /// Decryption failed: wrong key, or the bytes or their context were changed.
    Decrypt,
    /// The signature doesn't match the claimed device.
    BadSignature,
    /// Sealed for another device, scope, epoch or context.
    WrongContext,
    /// No key for this scope and epoch.
    NoKey,
    /// Too large for the format (or the protocol's update limit).
    TooLarge,
    /// The passphrase settings are outside what this build accepts.
    BadParams,
    /// A recovery key that doesn't read back (a typo, or its checksum doesn't match).
    BadRecoveryKey,
    /// Reading or writing a stream failed.
    Io(std::io::ErrorKind),
}

impl fmt::Display for Error {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(match self {
            Error::Random => "the system's random source failed",
            Error::Malformed => "malformed data",
            Error::Unsupported => "unsupported version",
            Error::Decrypt => "could not decrypt",
            Error::BadSignature => "bad signature",
            Error::WrongContext => "sealed for another context",
            Error::NoKey => "no key for this scope and epoch",
            Error::TooLarge => "too large",
            Error::BadParams => "passphrase settings out of range",
            Error::BadRecoveryKey => "not a valid recovery key",
            Error::Io(kind) => return write!(f, "i/o error: {kind}"),
        })
    }
}

impl std::error::Error for Error {}

impl From<std::io::Error> for Error {
    fn from(e: std::io::Error) -> Self {
        Error::Io(e.kind())
    }
}

pub type Result<T> = core::result::Result<T, Error>;

/// Fresh random bytes from the operating system.
pub(crate) fn random<const N: usize>() -> Result<[u8; N]> {
    let mut out = [0u8; N];
    getrandom::fill(&mut out).map_err(|_| Error::Random)?;
    Ok(out)
}

/// HKDF-SHA256 from a 32-byte key to a 32-byte subkey, one per purpose.
pub(crate) fn subkey(key: &[u8; 32], purpose: &[u8]) -> Result<zeroize::Zeroizing<[u8; 32]>> {
    let hk = hkdf::Hkdf::<sha2::Sha256>::new(Some(b"workspace-e2e-v1"), key);
    let mut out = zeroize::Zeroizing::new([0u8; 32]);
    // HKDF-SHA256 only refuses outputs over 8160 bytes; this never happens for 32.
    hk.expand(purpose, out.as_mut())
        .map_err(|_| Error::Malformed)?;
    Ok(out)
}
