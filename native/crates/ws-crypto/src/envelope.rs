//! Key envelopes: a scope key sealed to one member device with HPKE (RFC 9180, base mode,
//! DHKEM(X25519, HKDF-SHA256), HKDF-SHA256, ChaCha20-Poly1305), signed by the device that
//! made it.
//!
//! ```text
//! u8  version (1)
//! u8  suite   (1: the HPKE suite above)
//! u16 scope length, scope id (UTF-8)
//! u32 epoch
//! 32  recipient device fingerprint
//! 32  sender's Ed25519 key
//! 32  HPKE encapsulated key
//! 48  sealed scope key (32 + 16-byte tag)
//! 64  Ed25519 signature over everything above
//! ```
//!
//! The header (version to sender) is the HPKE AAD, so it can't be changed without the
//! envelope failing to open. Anyone (the server too) can check the signature; only the
//! recipient can open it. Opening tells the caller who sent it: it is up to the caller to
//! check that device may hand out keys for the scope (it's an admin's, or a member's).

use hpke::{
    Deserializable, OpModeR, OpModeS, Serializable, aead::ChaCha20Poly1305, kdf::HkdfSha256,
    single_shot_open, single_shot_seal,
};
use zeroize::Zeroizing;

use crate::{
    DeviceKeys, DevicePublic, Error, Result, ScopeKey,
    bytes::{In, Out},
    device::{Kem, verify_by},
};

const VERSION: u8 = 1;
const SUITE_X25519_CHACHA: u8 = 1;
const INFO: &[u8] = b"workspace-e2e-v1 scope-key";
const SIG_CONTEXT: &[u8] = b"workspace-e2e-v1 envelope-sig";
const ENC: usize = 32;
const SEALED: usize = 32 + 16;
const SIG: usize = 64;

/// What an envelope says on the outside (readable without opening it).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct EnvelopeInfo {
    pub scope: String,
    pub epoch: u32,
    /// The fingerprint of the device it's for.
    pub recipient: [u8; 32],
    /// The Ed25519 key of the device that made it.
    pub sender: [u8; 32],
}

/// A scope key taken out of an envelope, and who sent it.
#[derive(Debug)]
pub struct Opened {
    pub key: ScopeKey,
    pub sender: [u8; 32],
}

fn header(key: &ScopeKey, recipient: &[u8; 32], sender: &[u8; 32]) -> Result<Out> {
    let mut out = Out::default();
    out.u8(VERSION).u8(SUITE_X25519_CHACHA);
    out.id(key.scope())?;
    out.u32(key.epoch()).raw(recipient).raw(sender);
    Ok(out)
}

fn signed_message(body: &[u8]) -> Vec<u8> {
    [SIG_CONTEXT, body].concat()
}

/// Seals `key` for `recipient`, signed by `sender`.
pub fn seal(sender: &DeviceKeys, recipient: &DevicePublic, key: &ScopeKey) -> Result<Vec<u8>> {
    let sender_public = sender.public();
    let mut out = header(key, &recipient.fingerprint(), &sender_public.sign)?;
    let aad = out.0.clone();
    let (enc, sealed) = single_shot_seal::<ChaCha20Poly1305, HkdfSha256, Kem>(
        &OpModeS::Base,
        &recipient.kem_key()?,
        INFO,
        key.raw(),
        &aad,
    )
    .map_err(|_| Error::Malformed)?;
    out.raw(&enc.to_bytes()).raw(&sealed);
    let signature = sender.sign(&signed_message(&out.0));
    out.raw(&signature);
    Ok(out.0)
}

struct Parsed<'a> {
    info: EnvelopeInfo,
    aad: &'a [u8],
    enc: &'a [u8],
    sealed: &'a [u8],
}

fn parse(bytes: &[u8]) -> Result<(Parsed<'_>, &[u8], [u8; SIG])> {
    let (body, sig) = In(bytes).split_tail(SIG)?;
    let signature: [u8; SIG] = sig.try_into().map_err(|_| Error::Malformed)?;
    let mut r = In(body);
    if r.u8()? != VERSION || r.u8()? != SUITE_X25519_CHACHA {
        return Err(Error::Unsupported);
    }
    let scope = r.id()?.to_owned();
    let epoch = r.u32()?;
    let recipient = r.array()?;
    let sender = r.array()?;
    let aad_len = body.len().checked_sub(r.0.len()).ok_or(Error::Malformed)?;
    let aad = body.get(..aad_len).ok_or(Error::Malformed)?;
    let enc = r.take(ENC)?;
    let sealed = r.take(SEALED)?;
    r.end()?;
    if scope.is_empty() {
        return Err(Error::Malformed);
    }
    let info = EnvelopeInfo {
        scope,
        epoch,
        recipient,
        sender,
    };
    Ok((
        Parsed {
            info,
            aad,
            enc,
            sealed,
        },
        body,
        signature,
    ))
}

/// Reads the outside and checks the signature (no key needed: the server can do this).
pub fn verify(bytes: &[u8]) -> Result<EnvelopeInfo> {
    let (parsed, body, signature) = parse(bytes)?;
    verify_by(&parsed.info.sender, &signed_message(body), &signature)?;
    Ok(parsed.info)
}

/// Opens an envelope meant for `me`. Checks it's for this device and signed by the sender
/// it names; the caller checks the sender may hand out this scope's keys.
pub fn open(me: &DeviceKeys, bytes: &[u8]) -> Result<Opened> {
    let (parsed, body, signature) = parse(bytes)?;
    if parsed.info.recipient != me.public().fingerprint() {
        return Err(Error::WrongContext);
    }
    verify_by(&parsed.info.sender, &signed_message(body), &signature)?;
    let enc =
        <Kem as hpke::Kem>::EncappedKey::from_bytes(parsed.enc).map_err(|_| Error::Malformed)?;
    let (secret, _) = me.kem_keypair();
    let plain = Zeroizing::new(
        single_shot_open::<ChaCha20Poly1305, HkdfSha256, Kem>(
            &OpModeR::Base,
            &secret,
            &enc,
            INFO,
            parsed.sealed,
            parsed.aad,
        )
        .map_err(|_| Error::Decrypt)?,
    );
    let raw: [u8; 32] = plain.as_slice().try_into().map_err(|_| Error::Malformed)?;
    let key = ScopeKey::from_parts(&parsed.info.scope, parsed.info.epoch, raw)?;
    Ok(Opened {
        key,
        sender: parsed.info.sender,
    })
}

#[cfg(test)]
pub(crate) mod kat {
    //! RFC 9180 known-answer test for the suite envelopes use, through the same key
    //! derivation (`DeriveKeyPair`) devices use for their seeds.
    #![allow(clippy::unwrap_used, clippy::indexing_slicing)]
    use hpke::{Deserializable, Kem as _, OpModeR, Serializable, setup_receiver};

    use super::*;

    #[test]
    fn rfc9180_x25519_hkdf_sha256_chacha20poly1305() {
        let path = concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../../testdata/kat/hpke-x25519-chacha.json"
        );
        let v: serde_json::Value =
            serde_json::from_str(&std::fs::read_to_string(path).unwrap()).unwrap();
        let h = |k: &str| hex::decode(v[k].as_str().unwrap()).unwrap();
        let (sk, pk) = Kem::derive_keypair(&h("ikmR"));
        assert_eq!(pk.to_bytes().as_slice(), h("pkRm"));
        // hpke ≥ 0.15 clamps X25519 private keys when serialising (the same scalar).
        let mut clamped = h("skRm");
        clamped[0] &= 248;
        clamped[31] = (clamped[31] & 127) | 64;
        assert_eq!(sk.to_bytes().as_slice(), clamped);
        let enc = <Kem as hpke::Kem>::EncappedKey::from_bytes(&h("enc")).unwrap();
        let mut ctx = setup_receiver::<ChaCha20Poly1305, HkdfSha256, Kem>(
            &OpModeR::Base,
            &sk,
            &enc,
            &h("info"),
        )
        .unwrap();
        for e in v["encryptions"].as_array().unwrap() {
            let g = |k: &str| hex::decode(e[k].as_str().unwrap()).unwrap();
            assert_eq!(ctx.open(&g("ct"), &g("aad")).unwrap(), g("pt"));
        }
    }
}
