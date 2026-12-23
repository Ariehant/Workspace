//! Wraps a secret under another full-strength 32-byte key, such as a secret the OS keyring
//! (or Electron's `safeStorage`) keeps for this app.
//!
//! `u8 version (0x31) | 24 nonce | sealed secret (+16-byte tag)`, under
//! HKDF(key, "keywrap"), with `context` bound in as associated data so a blob made for one
//! purpose can't be used for another.

use zeroize::Zeroizing;

use crate::{
    Error, Result, aead,
    bytes::{In, Out},
    random, subkey,
};

const VERSION: u8 = 0x31;

fn aad(head: &[u8], context: &[u8]) -> Vec<u8> {
    [b"workspace-e2e-v1 keywrap".as_slice(), head, context].concat()
}

pub fn wrap(key: &[u8; 32], context: &[u8], secret: &[u8]) -> Result<Vec<u8>> {
    let nonce: [u8; aead::NONCE] = random()?;
    let mut out = Out::default();
    out.u8(VERSION).raw(&nonce);
    let sealed = aead::seal(
        &*subkey(key, b"keywrap")?,
        &nonce,
        &aad(&out.0, context),
        secret,
    )?;
    out.raw(&sealed);
    Ok(out.0)
}

pub fn unwrap(key: &[u8; 32], context: &[u8], blob: &[u8]) -> Result<Zeroizing<Vec<u8>>> {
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
        &*subkey(key, b"keywrap")?,
        &nonce,
        &aad(head, context),
        sealed,
    )?))
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used, clippy::indexing_slicing)]
    use super::*;

    #[test]
    fn wraps_and_binds_context() {
        let key = [7u8; 32];
        let blob = wrap(&key, b"db-key", b"secret").unwrap();
        assert_eq!(
            unwrap(&key, b"db-key", &blob).unwrap().as_slice(),
            b"secret"
        );
        assert_eq!(unwrap(&key, b"other", &blob).unwrap_err(), Error::Decrypt);
        assert_eq!(
            unwrap(&[8u8; 32], b"db-key", &blob).unwrap_err(),
            Error::Decrypt
        );
        let mut bad = blob.clone();
        bad[5] ^= 1;
        assert_eq!(unwrap(&key, b"db-key", &bad).unwrap_err(), Error::Decrypt);
    }
}
