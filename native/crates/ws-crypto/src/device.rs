//! A device's own keys: Ed25519 to sign, X25519 (through HPKE) to receive scope keys.

use core::fmt;

use ed25519_dalek::{Signature, Signer, SigningKey, VerifyingKey};
use hpke::{Deserializable, Kem as _, Serializable, kem::X25519HkdfSha256};
use sha2::{Digest, Sha256, Sha512};
use zeroize::{Zeroize, ZeroizeOnDrop, Zeroizing};

use crate::{Error, Result, random};

pub(crate) type Kem = X25519HkdfSha256;

/// The secret half of a device. Two 32-byte seeds; zeroized when dropped.
#[derive(Clone, Zeroize, ZeroizeOnDrop)]
pub struct DeviceKeys {
    sign_seed: [u8; 32],
    kem_seed: [u8; 32],
}

/// What other devices (and the server) know about a device.
#[derive(Clone, Copy, PartialEq, Eq, Hash)]
pub struct DevicePublic {
    /// Ed25519 public key.
    pub sign: [u8; 32],
    /// X25519 public key (HPKE DHKEM).
    pub kem: [u8; 32],
}

/// Size of [`DeviceKeys::to_secret_bytes`].
pub const DEVICE_SECRET_BYTES: usize = 64;

impl DeviceKeys {
    pub fn generate() -> Result<Self> {
        Ok(DeviceKeys {
            sign_seed: random()?,
            kem_seed: random()?,
        })
    }

    /// For wrapping with [`crate::lock`] or [`crate::recovery`]; zeroized when dropped.
    pub fn to_secret_bytes(&self) -> Zeroizing<[u8; DEVICE_SECRET_BYTES]> {
        let mut out = Zeroizing::new([0u8; DEVICE_SECRET_BYTES]);
        let (a, b) = out.split_at_mut(32);
        a.copy_from_slice(&self.sign_seed);
        b.copy_from_slice(&self.kem_seed);
        out
    }

    pub fn from_secret_bytes(bytes: &[u8]) -> Result<Self> {
        let (a, b) = bytes
            .split_at_checked(32)
            .filter(|(_, b)| b.len() == 32)
            .ok_or(Error::Malformed)?;
        let mut keys = DeviceKeys {
            sign_seed: [0; 32],
            kem_seed: [0; 32],
        };
        keys.sign_seed.copy_from_slice(a);
        keys.kem_seed.copy_from_slice(b);
        Ok(keys)
    }

    fn signing_key(&self) -> SigningKey {
        SigningKey::from_bytes(&self.sign_seed)
    }

    /// The HPKE key pair (derived from the seed as RFC 9180 `DeriveKeyPair`).
    pub(crate) fn kem_keypair(
        &self,
    ) -> (
        <Kem as hpke::Kem>::PrivateKey,
        <Kem as hpke::Kem>::PublicKey,
    ) {
        Kem::derive_keypair(&self.kem_seed)
    }

    pub fn public(&self) -> DevicePublic {
        let mut kem = [0u8; 32];
        kem.copy_from_slice(&self.kem_keypair().1.to_bytes());
        DevicePublic {
            sign: self.signing_key().verifying_key().to_bytes(),
            kem,
        }
    }

    pub(crate) fn sign(&self, message: &[u8]) -> [u8; 64] {
        self.signing_key().sign(message).to_bytes()
    }
}

impl DevicePublic {
    /// 64 bytes: the signing key, then the KEM key.
    pub fn to_bytes(&self) -> [u8; 64] {
        let mut out = [0u8; 64];
        let (a, b) = out.split_at_mut(32);
        a.copy_from_slice(&self.sign);
        b.copy_from_slice(&self.kem);
        out
    }

    /// Checks both keys are valid points before accepting them.
    pub fn from_bytes(bytes: &[u8]) -> Result<Self> {
        let (a, b) = bytes
            .split_at_checked(32)
            .filter(|(_, b)| b.len() == 32)
            .ok_or(Error::Malformed)?;
        let mut sign = [0u8; 32];
        let mut kem = [0u8; 32];
        sign.copy_from_slice(a);
        kem.copy_from_slice(b);
        VerifyingKey::from_bytes(&sign).map_err(|_| Error::Malformed)?;
        <Kem as hpke::Kem>::PublicKey::from_bytes(&kem).map_err(|_| Error::Malformed)?;
        Ok(DevicePublic { sign, kem })
    }

    /// SHA-256 over both keys: what a device is known by in envelopes.
    pub fn fingerprint(&self) -> [u8; 32] {
        let mut h = Sha256::new();
        h.update(b"workspace-device-v1");
        h.update(self.sign);
        h.update(self.kem);
        h.finalize().into()
    }

    /// 12 groups of 5 digits from the fingerprint (the safety-number layout: each group is
    /// 5 bytes of SHA-512 taken mod 100000), for two people to compare on screen or out loud.
    pub fn safety_code(&self) -> String {
        let digest = Sha512::new()
            .chain_update(b"workspace-safety-code-v1")
            .chain_update(self.fingerprint())
            .finalize();
        let (chunks, _) = digest.as_chunks::<5>();
        chunks
            .iter()
            .take(12)
            .map(|chunk| {
                let n = chunk.iter().fold(0u64, |acc, &b| (acc << 8) | u64::from(b));
                format!("{:05}", n % 100_000)
            })
            .collect::<Vec<_>>()
            .join(" ")
    }

    pub(crate) fn kem_key(&self) -> Result<<Kem as hpke::Kem>::PublicKey> {
        <Kem as hpke::Kem>::PublicKey::from_bytes(&self.kem).map_err(|_| Error::Malformed)
    }
}

/// Checks a signature by a bare Ed25519 key (strict: no malleable or small-order forms).
pub(crate) fn verify_by(sign: &[u8; 32], message: &[u8], signature: &[u8; 64]) -> Result<()> {
    let key = VerifyingKey::from_bytes(sign).map_err(|_| Error::BadSignature)?;
    key.verify_strict(message, &Signature::from_bytes(signature))
        .map_err(|_| Error::BadSignature)
}

impl fmt::Debug for DeviceKeys {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("DeviceKeys")
            .field("public", &self.public())
            .finish_non_exhaustive()
    }
}

impl fmt::Debug for DevicePublic {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "DevicePublic(")?;
        for b in self.fingerprint().iter().take(8) {
            write!(f, "{b:02x}")?;
        }
        write!(f, "…)")
    }
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used, clippy::indexing_slicing)]
    use super::*;

    /// RFC 8032 §7.1, test 1: our seed → key → signature path matches the standard.
    #[test]
    fn rfc8032_test_1() {
        let seed = hex::decode("9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60")
            .unwrap();
        let mut bytes = [0u8; 64];
        bytes[..32].copy_from_slice(&seed);
        let keys = DeviceKeys::from_secret_bytes(&bytes).unwrap();
        assert_eq!(
            hex::encode(keys.public().sign),
            "d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a"
        );
        assert_eq!(
            hex::encode(keys.sign(b"")),
            "e5564300c360ac729086e2cc806e828a84877f1eb8e5d974d873e065224901555fb8821590a33bacc61e39701cf9b46bd25bf5f0595bbe24655141438e7a100b"
        );
    }

    #[test]
    fn debug_never_shows_secrets() {
        let keys = DeviceKeys::generate().unwrap();
        let shown = format!("{keys:?}");
        let secret = keys.to_secret_bytes();
        assert!(!shown.contains(&hex::encode(&secret[..32])));
        assert!(!shown.contains(&hex::encode(&secret[32..])));
    }

    #[test]
    fn public_keys_round_trip_and_are_checked() {
        let p = DeviceKeys::generate().unwrap().public();
        assert_eq!(DevicePublic::from_bytes(&p.to_bytes()).unwrap(), p);
        assert_eq!(DevicePublic::from_bytes(&[0u8; 63]), Err(Error::Malformed));
        let code = p.safety_code();
        assert_eq!(code.len(), 12 * 5 + 11);
    }
}
