//! XChaCha20-Poly1305 with a 24-byte nonce (random nonces are safe at this size).

use chacha20poly1305::{
    KeyInit, XChaCha20Poly1305, XNonce,
    aead::{Aead, Payload},
};

use crate::{Error, Result};

pub(crate) const NONCE: usize = 24;
pub(crate) const TAG: usize = 16;

fn cipher(key: &[u8; 32]) -> Result<XChaCha20Poly1305> {
    XChaCha20Poly1305::new_from_slice(key).map_err(|_| Error::Malformed)
}

pub(crate) fn seal(key: &[u8; 32], nonce: &[u8; NONCE], aad: &[u8], msg: &[u8]) -> Result<Vec<u8>> {
    cipher(key)?
        .encrypt(&XNonce::from(*nonce), Payload { msg, aad })
        .map_err(|_| Error::TooLarge)
}

pub(crate) fn open(key: &[u8; 32], nonce: &[u8; NONCE], aad: &[u8], msg: &[u8]) -> Result<Vec<u8>> {
    cipher(key)?
        .decrypt(&XNonce::from(*nonce), Payload { msg, aad })
        .map_err(|_| Error::Decrypt)
}
