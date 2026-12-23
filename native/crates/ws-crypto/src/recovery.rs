//! A printable recovery key: 256 random bits plus a 24-bit checksum, written as 56
//! Crockford base32 characters in groups of four. It unwraps the same secrets the
//! passphrase does, for when the passphrase is forgotten or the device is gone.
//!
//! Wrapped blob: `u8 version (0x21) | 24 nonce | sealed secret (+16-byte tag)`, under
//! HKDF(recovery key, "recovery-wrap"). No slow hash is needed: the key is fully random.

use subtle::ConstantTimeEq;
use zeroize::{Zeroize, ZeroizeOnDrop, Zeroizing};

use crate::{
    Error, Result, aead,
    bytes::{In, Out},
    random, subkey,
};

const VERSION: u8 = 0x21;
const ALPHABET: &[u8; 32] = b"0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const CHECKSUM: usize = 3;
const RAW: usize = 32 + CHECKSUM;
/// Characters in a written key (without the dashes).
pub const CHARS: usize = RAW * 8 / 5;

/// A recovery key. Zeroized when dropped; `Debug` doesn't show it.
#[derive(Clone, Zeroize, ZeroizeOnDrop)]
pub struct RecoveryKey([u8; 32]);

fn checksum(key: &[u8; 32]) -> [u8; CHECKSUM] {
    let h = blake3::Hasher::new_derive_key("workspace recovery key checksum v1")
        .update(key)
        .finalize();
    let mut out = [0u8; CHECKSUM];
    out.copy_from_slice(h.as_bytes().get(..CHECKSUM).unwrap_or(&[0; CHECKSUM]));
    out
}

impl RecoveryKey {
    pub fn generate() -> Result<Self> {
        Ok(RecoveryKey(random()?))
    }

    /// The key written out, e.g. `7K3M-...` (14 groups of 4). Show it once; zeroized when dropped.
    pub fn reveal(&self) -> Zeroizing<String> {
        let mut raw = Zeroizing::new([0u8; RAW]);
        let (k, c) = raw.split_at_mut(32);
        k.copy_from_slice(&self.0);
        c.copy_from_slice(&checksum(&self.0));
        let mut out = Zeroizing::new(String::with_capacity(CHARS + CHARS / 4));
        let mut acc: u32 = 0;
        let mut bits: u32 = 0;
        let mut written = 0usize;
        for &b in raw.iter() {
            acc = (acc << 8) | u32::from(b);
            bits = bits.saturating_add(8);
            while bits >= 5 {
                bits = bits.saturating_sub(5);
                let idx = ((acc >> bits) & 31) as usize;
                if written > 0 && written.is_multiple_of(4) {
                    out.push('-');
                }
                out.push(char::from(*ALPHABET.get(idx).unwrap_or(&b'0')));
                written = written.saturating_add(1);
            }
        }
        acc.zeroize();
        out
    }

    /// Reads a written key back. Forgiving about case, spaces, dashes and the look-alikes
    /// I/L (→1) and O (→0); strict about the checksum.
    pub fn parse(text: &str) -> Result<Self> {
        let mut raw = Zeroizing::new([0u8; RAW]);
        let mut acc: u32 = 0;
        let mut bits: u32 = 0;
        let mut n = 0usize;
        let mut chars = 0usize;
        for c in text.chars() {
            let c = match c.to_ascii_uppercase() {
                ' ' | '-' | '\t' | '\n' => continue,
                'I' | 'L' => '1',
                'O' => '0',
                other => other,
            };
            let value = ALPHABET
                .iter()
                .position(|&a| char::from(a) == c)
                .ok_or(Error::BadRecoveryKey)?;
            chars = chars.saturating_add(1);
            if chars > CHARS {
                return Err(Error::BadRecoveryKey);
            }
            acc = (acc << 5) | value as u32;
            bits = bits.saturating_add(5);
            if bits >= 8 {
                bits = bits.saturating_sub(8);
                let slot = raw.get_mut(n).ok_or(Error::BadRecoveryKey)?;
                *slot = ((acc >> bits) & 0xff) as u8;
                n = n.saturating_add(1);
            }
        }
        acc.zeroize();
        if chars != CHARS || n != RAW {
            return Err(Error::BadRecoveryKey);
        }
        let (k, c) = raw.split_at(32);
        let mut key = [0u8; 32];
        key.copy_from_slice(k);
        let ok: bool = checksum(&key).ct_eq(c).into();
        let out = RecoveryKey(key);
        key.zeroize();
        match ok {
            true => Ok(out),
            false => Err(Error::BadRecoveryKey),
        }
    }

    fn wrap_key(&self) -> Result<Zeroizing<[u8; 32]>> {
        subkey(&self.0, b"recovery-wrap")
    }

    pub fn wrap(&self, secret: &[u8]) -> Result<Vec<u8>> {
        let nonce: [u8; aead::NONCE] = random()?;
        let mut out = Out::default();
        out.u8(VERSION).raw(&nonce);
        let sealed = aead::seal(&*self.wrap_key()?, &nonce, &out.0, secret)?;
        out.raw(&sealed);
        Ok(out.0)
    }

    pub fn unwrap(&self, blob: &[u8]) -> Result<Zeroizing<Vec<u8>>> {
        let mut r = In(blob);
        if r.u8()? != VERSION {
            return Err(Error::Unsupported);
        }
        let nonce: [u8; aead::NONCE] = r.array()?;
        let head = blob.get(..1 + aead::NONCE).ok_or(Error::Malformed)?;
        let sealed = r.rest();
        if sealed.len() < aead::TAG {
            return Err(Error::Malformed);
        }
        Ok(Zeroizing::new(aead::open(
            &*self.wrap_key()?,
            &nonce,
            head,
            sealed,
        )?))
    }
}

impl core::fmt::Debug for RecoveryKey {
    fn fmt(&self, f: &mut core::fmt::Formatter<'_>) -> core::fmt::Result {
        f.write_str("RecoveryKey(…)")
    }
}
