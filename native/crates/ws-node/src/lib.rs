//! Workspace's E2E crypto for Node, through napi-rs: `require('ws_node.node')`. The desktop
//! and the hub would load it this way (Phase 6). Secrets stay in Rust objects (zeroized when
//! Node collects them); a scope key's raw bytes never reach JavaScript, only sealed in an
//! envelope. Errors are thrown as `Error`s whose message starts with a stable code, like
//! `WS_BAD_SIGNATURE: bad signature`.

use napi::bindgen_prelude::{Buffer, Error, Result, Status};
use napi_derive::napi;
use ws_crypto::{
    DeviceKeys, DevicePublic, Keyring as RustKeyring, ScopeKey as RustScopeKey, envelope, file,
    lock, recovery, update,
};

fn code(e: &ws_crypto::Error) -> &'static str {
    use ws_crypto::Error as E;
    match e {
        E::Random => "WS_RANDOM",
        E::Malformed | E::BadRecoveryKey => "WS_MALFORMED",
        E::Unsupported => "WS_UNSUPPORTED",
        E::Decrypt => "WS_DECRYPT",
        E::BadSignature => "WS_BAD_SIGNATURE",
        E::WrongContext => "WS_WRONG_CONTEXT",
        E::NoKey => "WS_NO_KEY",
        E::TooLarge => "WS_TOO_LARGE",
        E::BadParams => "WS_OUT_OF_RANGE",
        E::Io(_) => "WS_INTERNAL",
    }
}

fn js(e: ws_crypto::Error) -> Error {
    Error::new(Status::GenericFailure, format!("{}: {e}", code(&e)))
}

fn public_from(bytes: &[u8]) -> Result<DevicePublic> {
    DevicePublic::from_bytes(bytes).map_err(js)
}

/// A device's keys.
#[napi]
pub struct Device {
    inner: DeviceKeys,
}

impl core::fmt::Debug for Device {
    fn fmt(&self, f: &mut core::fmt::Formatter<'_>) -> core::fmt::Result {
        f.write_str("Device(…)")
    }
}

#[napi]
impl Device {
    /// A device with fresh keys.
    #[napi(factory)]
    pub fn generate() -> Result<Device> {
        Ok(Device {
            inner: DeviceKeys::generate().map_err(js)?,
        })
    }

    /// A device from the secret `secret()` gave.
    #[napi(factory)]
    pub fn from_secret(secret: Buffer) -> Result<Device> {
        Ok(Device {
            inner: DeviceKeys::from_secret_bytes(&secret).map_err(js)?,
        })
    }

    /// The 64-byte secret, to keep wrapped (the OS keyring) between runs.
    #[napi]
    pub fn secret(&self) -> Buffer {
        self.inner.to_secret_bytes().to_vec().into()
    }

    /// The 64 bytes others seal to: Ed25519 then X25519.
    #[napi(getter)]
    pub fn public_keys(&self) -> Buffer {
        self.inner.public().to_bytes().to_vec().into()
    }

    /// The safety code two people compare (12 groups of 5 digits).
    #[napi(getter)]
    pub fn safety_code(&self) -> String {
        self.inner.public().safety_code()
    }
}

/// One scope's key in one epoch.
#[napi]
pub struct ScopeKey {
    inner: RustScopeKey,
}

impl core::fmt::Debug for ScopeKey {
    fn fmt(&self, f: &mut core::fmt::Formatter<'_>) -> core::fmt::Result {
        f.write_str("ScopeKey(…)")
    }
}

#[napi]
impl ScopeKey {
    /// A fresh key for `scope` in `epoch` (0 for a new scope).
    #[napi(factory)]
    pub fn generate(scope: String, epoch: u32) -> Result<ScopeKey> {
        Ok(ScopeKey {
            inner: RustScopeKey::generate(&scope, epoch).map_err(js)?,
        })
    }

    /// The next epoch's key (fresh), for after someone lost access.
    #[napi]
    pub fn rotate(&self) -> Result<ScopeKey> {
        Ok(ScopeKey {
            inner: self.inner.rotate().map_err(js)?,
        })
    }

    #[napi(getter)]
    pub fn scope(&self) -> String {
        self.inner.scope().to_owned()
    }

    #[napi(getter)]
    pub fn epoch(&self) -> u32 {
        self.inner.epoch()
    }
}

/// The scope keys a device holds.
#[napi]
pub struct Keyring {
    inner: RustKeyring,
}

impl core::fmt::Debug for Keyring {
    fn fmt(&self, f: &mut core::fmt::Formatter<'_>) -> core::fmt::Result {
        f.write_str("Keyring(…)")
    }
}

impl Default for Keyring {
    fn default() -> Self {
        Self::new()
    }
}

#[napi]
impl Keyring {
    #[napi(constructor)]
    pub fn new() -> Keyring {
        Keyring {
            inner: RustKeyring::new(),
        }
    }

    /// Adds a copy of `key`.
    #[napi]
    pub fn insert(&mut self, key: &ScopeKey) {
        self.inner.insert(key.inner.clone());
    }

    #[napi(getter)]
    pub fn size(&self) -> u32 {
        u32::try_from(self.inner.len()).unwrap_or(u32::MAX)
    }

    /// The newest epoch's key for `scope`: what new updates are sealed with.
    #[napi]
    pub fn current(&self, scope: String) -> Option<ScopeKey> {
        self.inner
            .current(&scope)
            .map(|k| ScopeKey { inner: k.clone() })
    }

    /// The key for `scope` in `epoch`, if this ring has it.
    #[napi]
    pub fn get(&self, scope: String, epoch: u32) -> Option<ScopeKey> {
        self.inner
            .get(&scope, epoch)
            .map(|k| ScopeKey { inner: k.clone() })
    }

    /// Forgets every epoch of `scope` (access to it was lost).
    #[napi]
    pub fn remove_scope(&mut self, scope: String) {
        self.inner.remove_scope(&scope);
    }
}

/// Seals `key` to the device with public keys `recipient` (64 bytes), signed by `sender`.
#[napi]
pub fn seal_envelope(sender: &Device, recipient: Buffer, key: &ScopeKey) -> Result<Buffer> {
    let sealed =
        envelope::seal(&sender.inner, &public_from(&recipient)?, &key.inner).map_err(js)?;
    Ok(sealed.into())
}

/// An opened envelope: the key, and the Ed25519 key of the device that sealed it.
#[napi]
pub struct OpenedEnvelope {
    key: RustScopeKey,
    sender: [u8; 32],
}

impl core::fmt::Debug for OpenedEnvelope {
    fn fmt(&self, f: &mut core::fmt::Formatter<'_>) -> core::fmt::Result {
        f.write_str("OpenedEnvelope(…)")
    }
}

#[napi]
impl OpenedEnvelope {
    #[napi(getter)]
    pub fn key(&self) -> ScopeKey {
        ScopeKey {
            inner: self.key.clone(),
        }
    }

    /// Check it's a device you trust to hand out this scope's keys.
    #[napi(getter)]
    pub fn sender(&self) -> Buffer {
        self.sender.to_vec().into()
    }
}

/// Opens an envelope meant for `me`.
#[napi]
pub fn open_envelope(me: &Device, sealed: Buffer) -> Result<OpenedEnvelope> {
    let opened = envelope::open(&me.inner, &sealed).map_err(js)?;
    Ok(OpenedEnvelope {
        key: opened.key,
        sender: opened.sender,
    })
}

/// The outside of a sealed update.
#[napi(object)]
#[allow(missing_debug_implementations)]
pub struct Header {
    pub scope: String,
    pub epoch: u32,
    pub author: Buffer,
}

impl From<update::Header> for Header {
    fn from(h: update::Header) -> Self {
        Header {
            scope: h.scope,
            epoch: h.epoch,
            author: h.author.to_vec().into(),
        }
    }
}

/// An opened update.
#[napi(object)]
#[allow(missing_debug_implementations)]
pub struct OpenedUpdate {
    pub header: Header,
    pub update: Buffer,
}

/// Seals a Yjs update for `doc` in `workspace` under `key`, signed by `author`.
#[napi]
pub fn seal_update(
    author: &Device,
    key: &ScopeKey,
    workspace: String,
    doc: String,
    update: Buffer,
) -> Result<Buffer> {
    Ok(
        update::seal(&author.inner, &key.inner, &workspace, &doc, &update)
            .map_err(js)?
            .into(),
    )
}

/// Checks a sealed update's signature without any key, and reads its outside.
#[napi]
pub fn verify_update(workspace: String, doc: String, sealed: Buffer) -> Result<Header> {
    Ok(update::verify(&workspace, &doc, &sealed)
        .map_err(js)?
        .into())
}

/// Checks the signature, then decrypts with the keyring's key for its scope and epoch.
#[napi]
pub fn open_update(
    ring: &Keyring,
    workspace: String,
    doc: String,
    sealed: Buffer,
) -> Result<OpenedUpdate> {
    let opened = update::open(&ring.inner, &workspace, &doc, &sealed).map_err(js)?;
    Ok(OpenedUpdate {
        header: opened.header.into(),
        update: opened.update.into(),
    })
}

/// The sealed updates in a bundle (or a single sealed update), each checked to parse.
#[napi]
pub fn unbundle(sealed: Buffer) -> Result<Vec<Buffer>> {
    Ok(update::unbundle(&sealed)
        .map_err(js)?
        .into_iter()
        .map(|item| item.to_vec().into())
        .collect())
}

/// Whether `bytes` is one valid client → server sync message (protocol v8).
#[napi]
pub fn is_client_message(bytes: Buffer) -> bool {
    ws_proto::decode_client(&bytes).is_ok()
}

/// Whether `bytes` is one valid server → client sync message.
#[napi]
pub fn is_server_message(bytes: Buffer) -> bool {
    ws_proto::decode_server(&bytes).is_ok()
}

/// Collects sealed updates into one bundle, as the server sends a doc's rows.
#[napi]
#[derive(Default)]
pub struct Bundler {
    items: Vec<Vec<u8>>,
}

impl core::fmt::Debug for Bundler {
    fn fmt(&self, f: &mut core::fmt::Formatter<'_>) -> core::fmt::Result {
        f.write_str("Bundler(…)")
    }
}

#[napi]
impl Bundler {
    #[napi(constructor)]
    pub fn new() -> Bundler {
        Bundler::default()
    }

    #[napi]
    pub fn push(&mut self, sealed: Buffer) {
        self.items.push(sealed.to_vec());
    }

    /// The bundle: `0xB1 | count | (length | sealed)*`.
    #[napi]
    pub fn finish(&self) -> Result<Buffer> {
        Ok(update::bundle(self.items.iter().map(Vec::as_slice))
            .map_err(js)?
            .into())
    }
}

/// One attachment's key. Wrapped under a scope key to travel; never seen raw by JavaScript.
#[napi]
pub struct FileKey {
    inner: file::FileKey,
}

impl core::fmt::Debug for FileKey {
    fn fmt(&self, f: &mut core::fmt::Formatter<'_>) -> core::fmt::Result {
        f.write_str("FileKey(…)")
    }
}

fn file_id(bytes: &[u8]) -> Result<file::FileId> {
    let raw: [u8; 32] = bytes
        .try_into()
        .map_err(|_| js(ws_crypto::Error::Malformed))?;
    Ok(file::FileId(raw))
}

#[napi]
impl FileKey {
    #[napi(factory)]
    pub fn generate() -> Result<FileKey> {
        Ok(FileKey {
            inner: file::FileKey::generate().map_err(js)?,
        })
    }

    /// This key wrapped under `scope`, bound to the file's 32-byte id.
    #[napi]
    pub fn wrap(&self, scope: &ScopeKey, file_id_bytes: Buffer) -> Result<Buffer> {
        Ok(
            file::wrap_key(&scope.inner, &file_id(&file_id_bytes)?, &self.inner)
                .map_err(js)?
                .into(),
        )
    }

    /// Unwraps with the right epoch's key from `ring`.
    #[napi(factory)]
    pub fn unwrap(ring: &Keyring, file_id_bytes: Buffer, wrapped: Buffer) -> Result<FileKey> {
        Ok(FileKey {
            inner: file::unwrap_key(&ring.inner, &file_id(&file_id_bytes)?, &wrapped)
                .map_err(js)?,
        })
    }
}

/// A file's id within a scope (keyed BLAKE3 of its plaintext), computed as it streams.
#[napi]
pub struct FileIdHasher {
    inner: file::FileIdHasher,
}

impl core::fmt::Debug for FileIdHasher {
    fn fmt(&self, f: &mut core::fmt::Formatter<'_>) -> core::fmt::Result {
        f.write_str("FileIdHasher(…)")
    }
}

#[napi]
impl FileIdHasher {
    #[napi(constructor)]
    pub fn new(scope: &ScopeKey) -> Result<FileIdHasher> {
        Ok(FileIdHasher {
            inner: file::FileIdHasher::new(&scope.inner).map_err(js)?,
        })
    }

    #[napi]
    pub fn update(&mut self, bytes: Buffer) {
        self.inner.update(&bytes);
    }

    /// The 32-byte id.
    #[napi]
    pub fn finish(&self) -> Buffer {
        self.inner.finish().0.to_vec().into()
    }
}

/// Encrypts a file pushed in pieces; holds at most 64 KiB of it at a time.
#[napi]
pub struct FileSealer {
    inner: Option<file::Sealer>,
}

impl core::fmt::Debug for FileSealer {
    fn fmt(&self, f: &mut core::fmt::Formatter<'_>) -> core::fmt::Result {
        f.write_str("FileSealer(…)")
    }
}

fn finished() -> Error {
    Error::new(Status::GenericFailure, "WS_FINISHED: already finished")
}

#[napi]
impl FileSealer {
    #[napi(constructor)]
    pub fn new(key: &FileKey) -> Result<FileSealer> {
        Ok(FileSealer {
            inner: Some(file::Sealer::new(&key.inner).map_err(js)?),
        })
    }

    /// Sealed bytes ready so far (maybe none).
    #[napi]
    pub fn push(&mut self, plain: Buffer) -> Result<Buffer> {
        let sealer = self.inner.as_mut().ok_or_else(finished)?;
        Ok(sealer.push(&plain).map_err(js)?.into())
    }

    /// The rest, ending with the last chunk.
    #[napi]
    pub fn finish(&mut self) -> Result<Buffer> {
        let sealer = self.inner.take().ok_or_else(finished)?;
        Ok(sealer.finish().map_err(js)?.into())
    }
}

/// Decrypts a file pushed in pieces. On an error, throw away everything it returned.
#[napi]
pub struct FileOpener {
    inner: Option<file::Opener>,
}

impl core::fmt::Debug for FileOpener {
    fn fmt(&self, f: &mut core::fmt::Formatter<'_>) -> core::fmt::Result {
        f.write_str("FileOpener(…)")
    }
}

#[napi]
impl FileOpener {
    #[napi(constructor)]
    pub fn new(key: &FileKey) -> Result<FileOpener> {
        Ok(FileOpener {
            inner: Some(file::Opener::new(&key.inner).map_err(js)?),
        })
    }

    #[napi]
    pub fn push(&mut self, sealed: Buffer) -> Result<Buffer> {
        let opener = self.inner.as_mut().ok_or_else(finished)?;
        Ok(opener.push(&sealed).map_err(js)?.into())
    }

    /// Checks the last chunk; throws if the file was cut short.
    #[napi]
    pub fn finish(&mut self) -> Result<Buffer> {
        let opener = self.inner.take().ok_or_else(finished)?;
        Ok(opener.finish().map_err(js)?.into())
    }
}

/// The size of a file of `plain` bytes once sealed.
#[napi]
pub fn sealed_file_length(plain: i64) -> Result<i64> {
    let plain = u64::try_from(plain).map_err(|_| js(ws_crypto::Error::BadParams))?;
    file::sealed_len(plain)
        .and_then(|n| i64::try_from(n).ok())
        .ok_or_else(|| js(ws_crypto::Error::TooLarge))
}

/// Wraps `secret` (a device secret) under a passphrase with Argon2id (64 MiB, 3 passes).
#[napi]
pub fn lock_wrap(passphrase: Buffer, secret: Buffer) -> Result<Buffer> {
    Ok(
        lock::wrap(&passphrase, &secret, lock::LockParams::RECOMMENDED)
            .map_err(js)?
            .into(),
    )
}

/// Unwraps what `lockWrap` made; throws `WS_DECRYPT` for a wrong passphrase.
#[napi]
pub fn lock_unwrap(passphrase: Buffer, blob: Buffer) -> Result<Buffer> {
    Ok(lock::unwrap(&passphrase, &blob)
        .map_err(js)?
        .to_vec()
        .into())
}

/// The printable recovery key: restores a person's device secret and scope keys.
#[napi]
pub struct RecoveryKey {
    inner: recovery::RecoveryKey,
}

impl core::fmt::Debug for RecoveryKey {
    fn fmt(&self, f: &mut core::fmt::Formatter<'_>) -> core::fmt::Result {
        f.write_str("RecoveryKey(…)")
    }
}

#[napi]
impl RecoveryKey {
    #[napi(factory)]
    pub fn generate() -> Result<RecoveryKey> {
        Ok(RecoveryKey {
            inner: recovery::RecoveryKey::generate().map_err(js)?,
        })
    }

    /// Reads a typed recovery key (spaces, dashes and case don't matter).
    #[napi(factory)]
    pub fn parse(text: String) -> Result<RecoveryKey> {
        Ok(RecoveryKey {
            inner: recovery::RecoveryKey::parse(&text).map_err(js)?,
        })
    }

    /// The key to show the person, once.
    #[napi]
    pub fn reveal(&self) -> String {
        self.inner.reveal().to_string()
    }

    #[napi]
    pub fn wrap(&self, secret: Buffer) -> Result<Buffer> {
        Ok(self.inner.wrap(&secret).map_err(js)?.into())
    }

    #[napi]
    pub fn unwrap(&self, blob: Buffer) -> Result<Buffer> {
        Ok(self.inner.unwrap(&blob).map_err(js)?.to_vec().into())
    }

    /// Every key in `ring`, sealed under this recovery key (for the server to keep).
    #[napi]
    pub fn seal_keyring(&self, ring: &Keyring) -> Result<Buffer> {
        let bytes = ring.inner.to_bytes().map_err(js)?;
        Ok(self.inner.wrap(&bytes).map_err(js)?.into())
    }

    /// The pair of `sealKeyring`.
    #[napi]
    pub fn open_keyring(&self, blob: Buffer) -> Result<Keyring> {
        let bytes = self.inner.unwrap(&blob).map_err(js)?;
        Ok(Keyring {
            inner: RustKeyring::from_bytes(&bytes).map_err(js)?,
        })
    }
}
