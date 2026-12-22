//! Sealed updates: a Yjs update encrypted under its scope's key and signed by its author.
//!
//! ```text
//! u8  version (1)
//! u16 scope length, scope id
//! u32 epoch
//! 32  author's Ed25519 key
//! 24  nonce (random)
//! ..  XChaCha20-Poly1305 ciphertext of the update (+16-byte tag)
//! 64  Ed25519 signature
//! ```
//!
//! The workspace and doc ids aren't in the bytes (the push already names the doc), but both
//! are bound in: the AEAD's associated data is
//! `"workspace-e2e-v1 update" | workspace | doc | header`, and the signature covers
//! `"workspace-e2e-v1 update-sig" | workspace | doc | everything before it`. So the server
//! can't move an update to another doc or workspace, or forge one; and since the signature
//! is over the ciphertext, the server (which knows device keys but not scope keys) can
//! refuse a forged push without being able to read it.

use crate::{
    DeviceKeys, Error, Keyring, Result, ScopeKey, aead,
    bytes::{In, Out},
    device::verify_by,
    random,
};

const VERSION: u8 = 1;
const AAD_CONTEXT: &[u8] = b"workspace-e2e-v1 update";
const SIG_CONTEXT: &[u8] = b"workspace-e2e-v1 update-sig";
const KEY_PURPOSE: &[u8] = b"update";
const SIG: usize = 64;

/// The largest sealed update: the sync protocol's `MAX_UPDATE_BYTES`.
pub const MAX_SEALED_BYTES: usize = 8 * 1024 * 1024;

/// What a sealed update says on the outside.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Header {
    pub scope: String,
    pub epoch: u32,
    /// The Ed25519 key of the device that wrote it.
    pub author: [u8; 32],
}

/// An opened update.
#[derive(Debug)]
pub struct Opened {
    pub header: Header,
    pub update: Vec<u8>,
}

fn context(prefix: &[u8], workspace: &str, doc: &str, rest: &[u8]) -> Result<Vec<u8>> {
    if workspace.is_empty() || doc.is_empty() {
        return Err(Error::Malformed);
    }
    let mut out = Out::default();
    out.raw(prefix);
    out.id(workspace)?;
    out.id(doc)?;
    out.raw(rest);
    Ok(out.0)
}

/// Seals `update` for `doc` in `workspace` with the scope's key, signed by `author`.
pub fn seal(
    author: &DeviceKeys,
    key: &ScopeKey,
    workspace: &str,
    doc: &str,
    update: &[u8],
) -> Result<Vec<u8>> {
    let mut out = Out::default();
    out.u8(VERSION);
    out.id(key.scope())?;
    out.u32(key.epoch()).raw(&author.public().sign);
    let nonce: [u8; aead::NONCE] = random()?;
    out.raw(&nonce);
    let aad = context(AAD_CONTEXT, workspace, doc, &out.0)?;
    let size = out
        .0
        .len()
        .checked_add(update.len())
        .and_then(|n| n.checked_add(aead::TAG + SIG))
        .ok_or(Error::TooLarge)?;
    if size > MAX_SEALED_BYTES {
        return Err(Error::TooLarge);
    }
    let sealed = aead::seal(&*key.derive(KEY_PURPOSE)?, &nonce, &aad, update)?;
    out.raw(&sealed);
    let signature = author.sign(&context(SIG_CONTEXT, workspace, doc, &out.0)?);
    out.raw(&signature);
    Ok(out.0)
}

struct Parsed<'a> {
    header: Header,
    head: &'a [u8],
    nonce: [u8; aead::NONCE],
    sealed: &'a [u8],
    body: &'a [u8],
    signature: [u8; SIG],
}

fn parse(bytes: &[u8]) -> Result<Parsed<'_>> {
    if bytes.len() > MAX_SEALED_BYTES {
        return Err(Error::TooLarge);
    }
    let (body, sig) = In(bytes).split_tail(SIG)?;
    let signature = sig.try_into().map_err(|_| Error::Malformed)?;
    let mut r = In(body);
    if r.u8()? != VERSION {
        return Err(Error::Unsupported);
    }
    let scope = r.id()?.to_owned();
    if scope.is_empty() {
        return Err(Error::Malformed);
    }
    let epoch = r.u32()?;
    let author = r.array()?;
    let nonce = r.array()?;
    let head_len = body.len().checked_sub(r.0.len()).ok_or(Error::Malformed)?;
    let head = body.get(..head_len).ok_or(Error::Malformed)?;
    let sealed = r.rest();
    if sealed.len() < aead::TAG {
        return Err(Error::Malformed);
    }
    Ok(Parsed {
        header: Header {
            scope,
            epoch,
            author,
        },
        head,
        nonce,
        sealed,
        body,
        signature,
    })
}

/// Reads the outside without checking anything (to find the key, or route the update).
pub fn peek(bytes: &[u8]) -> Result<Header> {
    Ok(parse(bytes)?.header)
}

/// Checks the author's signature for this workspace and doc. Needs no scope key: the server
/// and a keyless hub can refuse forgeries with it. The caller still checks the author is a
/// device of someone who may write the doc.
pub fn verify(workspace: &str, doc: &str, bytes: &[u8]) -> Result<Header> {
    let p = parse(bytes)?;
    verify_by(
        &p.header.author,
        &context(SIG_CONTEXT, workspace, doc, p.body)?,
        &p.signature,
    )?;
    Ok(p.header)
}

/// Checks the signature, then decrypts with the scope key for the update's epoch.
pub fn open(keys: &Keyring, workspace: &str, doc: &str, bytes: &[u8]) -> Result<Opened> {
    let p = parse(bytes)?;
    verify_by(
        &p.header.author,
        &context(SIG_CONTEXT, workspace, doc, p.body)?,
        &p.signature,
    )?;
    let key = keys
        .get(&p.header.scope, p.header.epoch)
        .ok_or(Error::NoKey)?;
    let aad = context(AAD_CONTEXT, workspace, doc, p.head)?;
    let update = aead::open(&*key.derive(KEY_PURPOSE)?, &p.nonce, &aad, p.sealed)?;
    Ok(Opened {
        header: p.header,
        update,
    })
}

/// The first byte of a bundle (a sealed update starts with its version, 1).
pub const BUNDLE: u8 = 0xB1;

/// Several sealed updates of one doc in one blob, oldest first: what a blind server sends
/// where a plain one would send a merged Yjs update (a catch-up, a doc's state), since it
/// can't merge what it can't read.
///
/// ```text
/// u8 0xB1 | u32 count | count × (u32 length | sealed update)
/// ```
pub fn bundle<'a>(items: impl IntoIterator<Item = &'a [u8]>) -> Result<Vec<u8>> {
    let mut out = Out::default();
    out.u8(BUNDLE);
    let start = out.0.len();
    out.u32(0);
    let mut count: u32 = 0;
    for item in items {
        // A bundle inside a bundle is flattened, so merging bundles stays one level deep.
        for one in unbundle(item)? {
            out.bytes32(one)?;
            count = count.checked_add(1).ok_or(Error::TooLarge)?;
        }
    }
    if let Some(slot) = out.0.get_mut(start..start.saturating_add(4)) {
        slot.copy_from_slice(&count.to_be_bytes());
    }
    Ok(out.0)
}

/// The sealed updates in `bytes`: a bundle's items, or `bytes` itself if it is one sealed
/// update. Each is only checked to parse ([`peek`]), not verified.
pub fn unbundle(bytes: &[u8]) -> Result<Vec<&[u8]>> {
    if bytes.first() != Some(&BUNDLE) {
        peek(bytes)?;
        return Ok(vec![bytes]);
    }
    let mut input = In::new(bytes.get(1..).ok_or(Error::Malformed)?);
    let count = input.u32()? as usize;
    // Each item takes at least its 4-byte length: no reserving from a claimed count.
    if count > input.remaining() / 4 {
        return Err(Error::Malformed);
    }
    let mut items = Vec::with_capacity(count);
    for _ in 0..count {
        let item = input.bytes32()?;
        peek(item)?;
        items.push(item);
    }
    input.end()?;
    Ok(items)
}
