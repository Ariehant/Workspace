//! Attachments: each file under its own random key, encrypted in 64 KiB chunks (the STREAM
//! construction), so a file can be encrypted and decrypted as it streams, and nothing can be
//! cut off, reordered or added without the last chunk failing to open.
//!
//! ```text
//! u8  version (1)
//! u8  log2 of the chunk size (16)
//! 19  nonce prefix (random)
//! then chunks: XChaCha20-Poly1305(chunk), nonce = prefix | u32 index | u8 last
//! ```
//!
//! Every chunk but the last holds exactly 64 KiB; the last holds 0–64 KiB (an empty file is
//! one empty last chunk). The 21-byte header is each chunk's associated data.
//!
//! The file key is wrapped under the scope key ([`wrap_key`]), bound to the file's id. The
//! id is a keyed BLAKE3 of the plaintext ([`FileId`]), keyed per scope epoch: the same file
//! in the same scope gets the same id (so uploads still dedupe), but the server can't tell
//! which well-known file it is.

use std::io::{Read, Write};

use zeroize::{Zeroize, ZeroizeOnDrop};

use crate::{
    Error, Keyring, Result, ScopeKey, aead,
    bytes::{In, Out},
    random, subkey,
};

const VERSION: u8 = 1;
const CHUNK_LOG2: u8 = 16;
/// Plaintext bytes per chunk.
pub const CHUNK: usize = 1 << CHUNK_LOG2;
const CT_CHUNK: usize = CHUNK + aead::TAG;
const PREFIX: usize = 19;
/// Bytes before the first chunk.
pub const HEADER: usize = 2 + PREFIX;

const WRAP_VERSION: u8 = 1;
const WRAP_CONTEXT: &[u8] = b"workspace-e2e-v1 file-key";

/// One file's key. Zeroized when dropped.
#[derive(Clone, Zeroize, ZeroizeOnDrop)]
pub struct FileKey([u8; 32]);

impl FileKey {
    pub fn generate() -> Result<Self> {
        Ok(FileKey(random()?))
    }
    /// For keeping the key somewhere already encrypted (the store's database).
    pub fn to_bytes(&self) -> zeroize::Zeroizing<[u8; 32]> {
        zeroize::Zeroizing::new(self.0)
    }

    pub fn from_bytes(bytes: &[u8]) -> Result<Self> {
        Ok(FileKey(bytes.try_into().map_err(|_| Error::Malformed)?))
    }

    fn stream_key(&self) -> Result<zeroize::Zeroizing<[u8; 32]>> {
        subkey(&self.0, b"file-stream")
    }
}

impl core::fmt::Debug for FileKey {
    fn fmt(&self, f: &mut core::fmt::Formatter<'_>) -> core::fmt::Result {
        f.write_str("FileKey(…)")
    }
}

/// The size of a file once encrypted.
pub fn sealed_len(plain: u64) -> Option<u64> {
    // At least one chunk (an empty file is one empty last chunk); a full last chunk is
    // still the last, so exact multiples get no extra one.
    let chunks = plain.div_ceil(CHUNK as u64).max(1);
    plain
        .checked_add(chunks.checked_mul(aead::TAG as u64)?)?
        .checked_add(HEADER as u64)
}

fn nonce(prefix: &[u8; PREFIX], index: u32, last: bool) -> [u8; aead::NONCE] {
    let mut n = [0u8; aead::NONCE];
    let (p, rest) = n.split_at_mut(PREFIX);
    p.copy_from_slice(prefix);
    let (i, l) = rest.split_at_mut(4);
    i.copy_from_slice(&index.to_be_bytes());
    if let Some(flag) = l.first_mut() {
        *flag = u8::from(last);
    }
    n
}

/// Reads until `buf` is full or the stream ends; returns how much was read.
fn read_full(r: &mut impl Read, buf: &mut [u8]) -> Result<usize> {
    let mut filled = 0;
    while let Some(rest) = buf.get_mut(filled..) {
        if rest.is_empty() {
            break;
        }
        match r.read(rest) {
            Ok(0) => break,
            Ok(n) => filled = filled.checked_add(n).ok_or(Error::Malformed)?,
            Err(e) if e.kind() == std::io::ErrorKind::Interrupted => {}
            Err(e) => return Err(e.into()),
        }
    }
    Ok(filled)
}

/// Encrypts `input` to `output`; returns the plaintext length.
pub fn seal_stream(key: &FileKey, mut input: impl Read, mut output: impl Write) -> Result<u64> {
    let prefix: [u8; PREFIX] = random()?;
    let mut header = Out::default();
    header.u8(VERSION).u8(CHUNK_LOG2).raw(&prefix);
    output.write_all(&header.0)?;
    let stream_key = key.stream_key()?;
    let mut cur = zeroize::Zeroizing::new(vec![0u8; CHUNK]);
    let mut next = zeroize::Zeroizing::new(vec![0u8; CHUNK]);
    let mut n = read_full(&mut input, &mut cur)?;
    let mut index: u32 = 0;
    let mut total: u64 = 0;
    loop {
        // A full chunk might be the last: look ahead to know.
        let m = if n == CHUNK {
            read_full(&mut input, &mut next)?
        } else {
            0
        };
        let last = m == 0;
        let plain = cur.get(..n).ok_or(Error::Malformed)?;
        output.write_all(&aead::seal(
            &stream_key,
            &nonce(&prefix, index, last),
            &header.0,
            plain,
        )?)?;
        total = total.checked_add(n as u64).ok_or(Error::TooLarge)?;
        if last {
            break;
        }
        core::mem::swap(&mut cur, &mut next);
        n = m;
        index = index.checked_add(1).ok_or(Error::TooLarge)?;
    }
    output.flush()?;
    Ok(total)
}

/// Decrypts `input` to `output`; returns the plaintext length.
///
/// Chunks are written as they're checked, so on an error the output so far must be thrown
/// away (it is a correct prefix, but the file is not whole). [`open`] does that for you.
pub fn open_stream(key: &FileKey, mut input: impl Read, mut output: impl Write) -> Result<u64> {
    let mut header = [0u8; HEADER];
    if read_full(&mut input, &mut header)? != HEADER {
        return Err(Error::Malformed);
    }
    let mut h = In(&header);
    if h.u8()? != VERSION || h.u8()? != CHUNK_LOG2 {
        return Err(Error::Unsupported);
    }
    let prefix: [u8; PREFIX] = h.array()?;
    let stream_key = key.stream_key()?;
    let mut cur = vec![0u8; CT_CHUNK];
    let mut next = vec![0u8; CT_CHUNK];
    let mut n = read_full(&mut input, &mut cur)?;
    if n < aead::TAG {
        return Err(Error::Malformed);
    }
    let mut index: u32 = 0;
    let mut total: u64 = 0;
    loop {
        let m = if n == CT_CHUNK {
            read_full(&mut input, &mut next)?
        } else {
            0
        };
        let last = m == 0;
        let sealed = cur.get(..n).ok_or(Error::Malformed)?;
        let plain = zeroize::Zeroizing::new(aead::open(
            &stream_key,
            &nonce(&prefix, index, last),
            &header,
            sealed,
        )?);
        output.write_all(&plain)?;
        total = total
            .checked_add(plain.len() as u64)
            .ok_or(Error::TooLarge)?;
        if last {
            break;
        }
        if m < aead::TAG {
            return Err(Error::Malformed);
        }
        core::mem::swap(&mut cur, &mut next);
        n = m;
        index = index.checked_add(1).ok_or(Error::TooLarge)?;
    }
    output.flush()?;
    Ok(total)
}

/// Encrypts a whole file in memory.
pub fn seal(key: &FileKey, plain: &[u8]) -> Result<Vec<u8>> {
    let mut out = Vec::with_capacity(
        usize::try_from(sealed_len(plain.len() as u64).ok_or(Error::TooLarge)?)
            .map_err(|_| Error::TooLarge)?,
    );
    seal_stream(key, plain, &mut out)?;
    Ok(out)
}

/// Decrypts a whole file in memory; returns nothing unless all of it checks out.
pub fn open(key: &FileKey, sealed: &[u8]) -> Result<Vec<u8>> {
    let mut out = Vec::with_capacity(sealed.len());
    open_stream(key, sealed, &mut out)?;
    Ok(out)
}

/// A file's id within a scope: keyed BLAKE3 of its plaintext.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub struct FileId(pub [u8; 32]);

impl FileId {
    pub fn of(key: &ScopeKey, plain: &[u8]) -> Result<Self> {
        let mut h = FileIdHasher::new(key)?;
        h.update(plain);
        Ok(h.finish())
    }

    pub fn to_hex(&self) -> String {
        self.0.iter().map(|b| format!("{b:02x}")).collect()
    }
}

/// Computes a [`FileId`] as the file streams by.
#[derive(Debug, Clone)]
pub struct FileIdHasher(blake3::Hasher);

impl FileIdHasher {
    pub fn new(key: &ScopeKey) -> Result<Self> {
        Ok(FileIdHasher(blake3::Hasher::new_keyed(
            &*key.derive(b"file-id")?,
        )))
    }
    pub fn update(&mut self, bytes: &[u8]) {
        self.0.update(bytes);
    }
    pub fn finish(&self) -> FileId {
        FileId(*self.0.finalize().as_bytes())
    }
}

fn wrap_aad(head: &[u8], id: &FileId) -> Vec<u8> {
    [WRAP_CONTEXT, head, &id.0].concat()
}

/// Wraps a file key under the scope key, bound to the file's id.
///
/// `u8 version | u16 scope length, scope | u32 epoch | 24 nonce | 48 sealed key`
pub fn wrap_key(scope: &ScopeKey, id: &FileId, key: &FileKey) -> Result<Vec<u8>> {
    let mut out = Out::default();
    out.u8(WRAP_VERSION);
    out.id(scope.scope())?;
    out.u32(scope.epoch());
    let nonce: [u8; aead::NONCE] = random()?;
    out.raw(&nonce);
    let aad = wrap_aad(&out.0, id);
    let sealed = aead::seal(&*scope.derive(b"file-key-wrap")?, &nonce, &aad, &key.0)?;
    out.raw(&sealed);
    Ok(out.0)
}

/// Unwraps a file key with the right epoch's scope key from `keys`.
pub fn unwrap_key(keys: &Keyring, id: &FileId, wrapped: &[u8]) -> Result<FileKey> {
    let mut r = In(wrapped);
    if r.u8()? != WRAP_VERSION {
        return Err(Error::Unsupported);
    }
    let scope = r.id()?;
    let epoch = r.u32()?;
    let nonce: [u8; aead::NONCE] = r.array()?;
    let head_len = wrapped
        .len()
        .checked_sub(r.0.len())
        .ok_or(Error::Malformed)?;
    let head = wrapped.get(..head_len).ok_or(Error::Malformed)?;
    let sealed = r.take(32 + aead::TAG)?;
    r.end()?;
    let key = keys.get(scope, epoch).ok_or(Error::NoKey)?;
    let plain = zeroize::Zeroizing::new(aead::open(
        &*key.derive(b"file-key-wrap")?,
        &nonce,
        &wrap_aad(head, id),
        sealed,
    )?);
    let raw: [u8; 32] = plain.as_slice().try_into().map_err(|_| Error::Malformed)?;
    Ok(FileKey(raw))
}
