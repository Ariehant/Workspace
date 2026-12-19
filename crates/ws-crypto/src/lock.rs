//! A device's secrets at rest under a passphrase (the app lock): Argon2id, then
//! XChaCha20-Poly1305.
//!
//! ```text
//! u8  version (0x11)
//! u32 memory (KiB), u32 passes, u8 lanes   (Argon2id)
//! 16  salt
//! 24  nonce
//! ..  sealed secret (+16-byte tag)
//! ```
//!
//! The settings are stored with the blob, so they can be raised later, and the header is the
//! associated data, so they can't be lowered by editing the file. Settings outside
//! [`LockParams::MIN`]..[`LockParams::MAX`] are refused both ways: a blob can't be made weak,
//! and can't make unlocking take minutes and gigabytes.

use argon2::{Algorithm, Argon2, Params, Version};
use zeroize::Zeroizing;

use crate::{
    Error, Result, aead,
    bytes::{In, Out},
    random,
};

const VERSION: u8 = 0x11;
const SALT: usize = 16;

/// Argon2id settings.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct LockParams {
    pub memory_kib: u32,
    pub passes: u32,
    pub lanes: u8,
}

impl LockParams {
    /// What new locks use: 64 MiB, 3 passes (well above OWASP's 19 MiB × 2).
    pub const RECOMMENDED: LockParams = LockParams {
        memory_kib: 64 * 1024,
        passes: 3,
        lanes: 1,
    };
    /// The weakest accepted: OWASP's minimum for Argon2id.
    pub const MIN: LockParams = LockParams {
        memory_kib: 19 * 1024,
        passes: 2,
        lanes: 1,
    };
    /// The strongest accepted (so a planted blob can't stall unlocking).
    pub const MAX: LockParams = LockParams {
        memory_kib: 1024 * 1024,
        passes: 16,
        lanes: 8,
    };

    fn check(&self) -> Result<Argon2<'static>> {
        let ok = (Self::MIN.memory_kib..=Self::MAX.memory_kib).contains(&self.memory_kib)
            && (Self::MIN.passes..=Self::MAX.passes).contains(&self.passes)
            && (Self::MIN.lanes..=Self::MAX.lanes).contains(&self.lanes);
        if !ok {
            return Err(Error::BadParams);
        }
        let params = Params::new(
            self.memory_kib,
            self.passes,
            u32::from(self.lanes),
            Some(32),
        )
        .map_err(|_| Error::BadParams)?;
        Ok(Argon2::new(Algorithm::Argon2id, Version::V0x13, params))
    }

    fn derive(&self, passphrase: &[u8], salt: &[u8; SALT]) -> Result<Zeroizing<[u8; 32]>> {
        let mut key = Zeroizing::new([0u8; 32]);
        self.check()?
            .hash_password_into(passphrase, salt, key.as_mut())
            .map_err(|_| Error::BadParams)?;
        Ok(key)
    }
}

impl Default for LockParams {
    fn default() -> Self {
        Self::RECOMMENDED
    }
}

/// Wraps `secret` under `passphrase`.
pub fn wrap(passphrase: &[u8], secret: &[u8], params: LockParams) -> Result<Vec<u8>> {
    let salt: [u8; SALT] = random()?;
    let nonce: [u8; aead::NONCE] = random()?;
    let key = params.derive(passphrase, &salt)?;
    let mut out = Out::default();
    out.u8(VERSION)
        .u32(params.memory_kib)
        .u32(params.passes)
        .u8(params.lanes)
        .raw(&salt)
        .raw(&nonce);
    let sealed = aead::seal(&key, &nonce, &out.0, secret)?;
    out.raw(&sealed);
    Ok(out.0)
}

/// The settings a blob was made with (to tell whether it should be re-wrapped stronger).
pub fn params_of(blob: &[u8]) -> Result<LockParams> {
    let mut r = In(blob);
    if r.u8()? != VERSION {
        return Err(Error::Unsupported);
    }
    Ok(LockParams {
        memory_kib: r.u32()?,
        passes: r.u32()?,
        lanes: r.u8()?,
    })
}

/// Unwraps with `passphrase`. A wrong passphrase is [`Error::Decrypt`].
pub fn unwrap(passphrase: &[u8], blob: &[u8]) -> Result<Zeroizing<Vec<u8>>> {
    let params = params_of(blob)?;
    let mut r = In(blob);
    r.take(1 + 4 + 4 + 1)?;
    let salt: [u8; SALT] = r.array()?;
    let nonce: [u8; aead::NONCE] = r.array()?;
    let head = blob
        .get(..blob.len().checked_sub(r.0.len()).ok_or(Error::Malformed)?)
        .ok_or(Error::Malformed)?;
    let sealed = r.rest();
    if sealed.len() < aead::TAG {
        return Err(Error::Malformed);
    }
    let key = params.derive(passphrase, &salt)?;
    Ok(Zeroizing::new(aead::open(&key, &nonce, head, sealed)?))
}
