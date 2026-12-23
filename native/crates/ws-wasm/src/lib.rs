//! Workspace's E2E crypto and protocol checks for the web app, as WASM: the same code the
//! desktop and hub run natively, built for `wasm32-unknown-unknown` with wasm-bindgen.
//! Randomness comes from `crypto.getRandomValues`. Secrets stay in WASM memory (zeroized
//! when the object is freed: call `.free()` when done, as finalizers aren't guaranteed);
//! a scope key's raw bytes never reach JavaScript. Errors are thrown with a stable code at
//! the start of the message, like `WS_BAD_SIGNATURE: bad signature`.

use wasm_bindgen::prelude::*;
use ws_crypto::{
    DeviceKeys, DevicePublic, Keyring as RustKeyring, ScopeKey as RustScopeKey, envelope, file,
    recovery, update,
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

fn js(e: ws_crypto::Error) -> JsError {
    JsError::new(&format!("{}: {e}", code(&e)))
}

macro_rules! redacted_debug {
    ($($t:ty),*) => {$(
        impl core::fmt::Debug for $t {
            fn fmt(&self, f: &mut core::fmt::Formatter<'_>) -> core::fmt::Result {
                f.write_str(concat!(stringify!($t), "(…)"))
            }
        }
    )*};
}

/// A device's keys.
#[wasm_bindgen]
pub struct Device {
    inner: DeviceKeys,
}

#[wasm_bindgen]
impl Device {
    /// A device with fresh keys.
    pub fn generate() -> Result<Device, JsError> {
        Ok(Device {
            inner: DeviceKeys::generate().map_err(js)?,
        })
    }

    /// A device from the secret `secret()` gave.
    #[wasm_bindgen(js_name = fromSecret)]
    pub fn from_secret(secret: &[u8]) -> Result<Device, JsError> {
        Ok(Device {
            inner: DeviceKeys::from_secret_bytes(secret).map_err(js)?,
        })
    }

    /// The 64-byte secret, to keep wrapped between runs.
    pub fn secret(&self) -> Vec<u8> {
        self.inner.to_secret_bytes().to_vec()
    }

    /// The 64 bytes others seal to: Ed25519 then X25519.
    #[wasm_bindgen(getter, js_name = publicKeys)]
    pub fn public_keys(&self) -> Vec<u8> {
        self.inner.public().to_bytes().to_vec()
    }

    /// The safety code two people compare (12 groups of 5 digits).
    #[wasm_bindgen(getter, js_name = safetyCode)]
    pub fn safety_code(&self) -> String {
        self.inner.public().safety_code()
    }
}

/// One scope's key in one epoch.
#[wasm_bindgen]
pub struct ScopeKey {
    inner: RustScopeKey,
}

#[wasm_bindgen]
impl ScopeKey {
    /// A fresh key for `scope` in `epoch` (0 for a new scope).
    pub fn generate(scope: &str, epoch: u32) -> Result<ScopeKey, JsError> {
        Ok(ScopeKey {
            inner: RustScopeKey::generate(scope, epoch).map_err(js)?,
        })
    }

    /// The next epoch's key (fresh), for after someone lost access.
    pub fn rotate(&self) -> Result<ScopeKey, JsError> {
        Ok(ScopeKey {
            inner: self.inner.rotate().map_err(js)?,
        })
    }

    #[wasm_bindgen(getter)]
    pub fn scope(&self) -> String {
        self.inner.scope().to_owned()
    }

    #[wasm_bindgen(getter)]
    pub fn epoch(&self) -> u32 {
        self.inner.epoch()
    }
}

/// The scope keys a device holds.
#[wasm_bindgen]
pub struct Keyring {
    inner: RustKeyring,
}

impl Default for Keyring {
    fn default() -> Self {
        Self::new()
    }
}

#[wasm_bindgen]
impl Keyring {
    #[wasm_bindgen(constructor)]
    pub fn new() -> Keyring {
        Keyring {
            inner: RustKeyring::new(),
        }
    }

    /// Adds a copy of `key`.
    pub fn insert(&mut self, key: &ScopeKey) {
        self.inner.insert(key.inner.clone());
    }

    #[wasm_bindgen(getter)]
    pub fn size(&self) -> u32 {
        u32::try_from(self.inner.len()).unwrap_or(u32::MAX)
    }

    /// The newest epoch's key for `scope`: what new updates are sealed with.
    pub fn current(&self, scope: &str) -> Option<ScopeKey> {
        self.inner
            .current(scope)
            .map(|k| ScopeKey { inner: k.clone() })
    }

    /// The key for `scope` in `epoch`, if this ring has it.
    pub fn get(&self, scope: &str, epoch: u32) -> Option<ScopeKey> {
        self.inner
            .get(scope, epoch)
            .map(|k| ScopeKey { inner: k.clone() })
    }

    /// Forgets every epoch of `scope` (access to it was lost).
    #[wasm_bindgen(js_name = removeScope)]
    pub fn remove_scope(&mut self, scope: &str) {
        self.inner.remove_scope(scope);
    }
}

/// An opened envelope.
#[wasm_bindgen]
pub struct OpenedEnvelope {
    key: RustScopeKey,
    sender: [u8; 32],
}

#[wasm_bindgen]
impl OpenedEnvelope {
    #[wasm_bindgen(getter)]
    pub fn key(&self) -> ScopeKey {
        ScopeKey {
            inner: self.key.clone(),
        }
    }

    /// The Ed25519 key of the device that sealed it: check it's one you trust.
    #[wasm_bindgen(getter)]
    pub fn sender(&self) -> Vec<u8> {
        self.sender.to_vec()
    }
}

/// The outside of a sealed update (and, when opened, the update).
#[wasm_bindgen]
pub struct Header {
    scope: String,
    epoch: u32,
    author: [u8; 32],
    update: Option<Vec<u8>>,
}

#[wasm_bindgen]
impl Header {
    #[wasm_bindgen(getter)]
    pub fn scope(&self) -> String {
        self.scope.clone()
    }

    #[wasm_bindgen(getter)]
    pub fn epoch(&self) -> u32 {
        self.epoch
    }

    #[wasm_bindgen(getter)]
    pub fn author(&self) -> Vec<u8> {
        self.author.to_vec()
    }

    /// The opened Yjs update (undefined after verifyUpdate, which has no key).
    #[wasm_bindgen(getter)]
    pub fn update(&self) -> Option<Vec<u8>> {
        self.update.clone()
    }
}

redacted_debug!(Device, ScopeKey, Keyring, OpenedEnvelope, Header);

impl Header {
    fn new(h: update::Header, update: Option<Vec<u8>>) -> Header {
        Header {
            scope: h.scope,
            epoch: h.epoch,
            author: h.author,
            update,
        }
    }
}

/// Seals `key` to the device with public keys `recipient` (64 bytes), signed by `sender`.
#[wasm_bindgen(js_name = sealEnvelope)]
pub fn seal_envelope(
    sender: &Device,
    recipient: &[u8],
    key: &ScopeKey,
) -> Result<Vec<u8>, JsError> {
    let recipient = DevicePublic::from_bytes(recipient).map_err(js)?;
    envelope::seal(&sender.inner, &recipient, &key.inner).map_err(js)
}

/// Opens an envelope meant for `me`.
#[wasm_bindgen(js_name = openEnvelope)]
pub fn open_envelope(me: &Device, sealed: &[u8]) -> Result<OpenedEnvelope, JsError> {
    let opened = envelope::open(&me.inner, sealed).map_err(js)?;
    Ok(OpenedEnvelope {
        key: opened.key,
        sender: opened.sender,
    })
}

/// Seals a Yjs update for `doc` in `workspace` under `key`, signed by `author`.
#[wasm_bindgen(js_name = sealUpdate)]
pub fn seal_update(
    author: &Device,
    key: &ScopeKey,
    workspace: &str,
    doc: &str,
    update: &[u8],
) -> Result<Vec<u8>, JsError> {
    update::seal(&author.inner, &key.inner, workspace, doc, update).map_err(js)
}

/// Checks a sealed update's signature without any key, and reads its outside.
#[wasm_bindgen(js_name = verifyUpdate)]
pub fn verify_update(workspace: &str, doc: &str, sealed: &[u8]) -> Result<Header, JsError> {
    Ok(Header::new(
        update::verify(workspace, doc, sealed).map_err(js)?,
        None,
    ))
}

/// Checks the signature, then decrypts with the keyring's key for its scope and epoch.
#[wasm_bindgen(js_name = openUpdate)]
pub fn open_update(
    ring: &Keyring,
    workspace: &str,
    doc: &str,
    sealed: &[u8],
) -> Result<Header, JsError> {
    let opened = update::open(&ring.inner, workspace, doc, sealed).map_err(js)?;
    Ok(Header::new(opened.header, Some(opened.update)))
}

/// How many sealed updates a bundle (or a single sealed update) holds.
#[wasm_bindgen(js_name = bundleCount)]
pub fn bundle_count(sealed: &[u8]) -> Result<u32, JsError> {
    let n = update::unbundle(sealed).map_err(js)?.len();
    u32::try_from(n).map_err(|_| JsError::new("WS_TOO_LARGE: too large"))
}

/// The `index`th sealed update in a bundle.
#[wasm_bindgen(js_name = bundleItem)]
pub fn bundle_item(sealed: &[u8], index: u32) -> Result<Vec<u8>, JsError> {
    let items = update::unbundle(sealed).map_err(js)?;
    usize::try_from(index)
        .ok()
        .and_then(|i| items.get(i))
        .map(|item| item.to_vec())
        .ok_or_else(|| JsError::new("WS_OUT_OF_RANGE: out of range"))
}

/// Whether `bytes` is one valid client → server sync message (protocol v8).
#[wasm_bindgen(js_name = isClientMessage)]
pub fn is_client_message(bytes: &[u8]) -> bool {
    ws_proto::decode_client(bytes).is_ok()
}

/// Whether `bytes` is one valid server → client sync message.
#[wasm_bindgen(js_name = isServerMessage)]
pub fn is_server_message(bytes: &[u8]) -> bool {
    ws_proto::decode_server(bytes).is_ok()
}

fn finished() -> JsError {
    JsError::new("WS_FINISHED: already finished")
}

/// Collects sealed updates into one bundle, as the server sends a doc's rows.
#[wasm_bindgen]
#[derive(Default)]
pub struct Bundler {
    items: Vec<Vec<u8>>,
}

#[wasm_bindgen]
impl Bundler {
    #[wasm_bindgen(constructor)]
    pub fn new() -> Bundler {
        Bundler::default()
    }

    pub fn push(&mut self, sealed: &[u8]) {
        self.items.push(sealed.to_vec());
    }

    /// The bundle: `0xB1 | count | (length | sealed)*`.
    pub fn finish(&self) -> Result<Vec<u8>, JsError> {
        update::bundle(self.items.iter().map(Vec::as_slice)).map_err(js)
    }
}

/// One attachment's key. Wrapped under a scope key to travel; never seen raw by JavaScript.
#[wasm_bindgen]
pub struct FileKey {
    inner: file::FileKey,
}

fn file_id(bytes: &[u8]) -> Result<file::FileId, JsError> {
    let raw: [u8; 32] = bytes
        .try_into()
        .map_err(|_| js(ws_crypto::Error::Malformed))?;
    Ok(file::FileId(raw))
}

#[wasm_bindgen]
impl FileKey {
    pub fn generate() -> Result<FileKey, JsError> {
        Ok(FileKey {
            inner: file::FileKey::generate().map_err(js)?,
        })
    }

    /// This key wrapped under `scope`, bound to the file's 32-byte id.
    pub fn wrap(&self, scope: &ScopeKey, file_id_bytes: &[u8]) -> Result<Vec<u8>, JsError> {
        file::wrap_key(&scope.inner, &file_id(file_id_bytes)?, &self.inner).map_err(js)
    }

    /// Unwraps with the right epoch's key from `ring`.
    pub fn unwrap(
        ring: &Keyring,
        file_id_bytes: &[u8],
        wrapped: &[u8],
    ) -> Result<FileKey, JsError> {
        Ok(FileKey {
            inner: file::unwrap_key(&ring.inner, &file_id(file_id_bytes)?, wrapped).map_err(js)?,
        })
    }
}

/// A file's id within a scope (keyed BLAKE3 of its plaintext), computed as it streams.
#[wasm_bindgen]
pub struct FileIdHasher {
    inner: file::FileIdHasher,
}

#[wasm_bindgen]
impl FileIdHasher {
    #[wasm_bindgen(constructor)]
    pub fn new(scope: &ScopeKey) -> Result<FileIdHasher, JsError> {
        Ok(FileIdHasher {
            inner: file::FileIdHasher::new(&scope.inner).map_err(js)?,
        })
    }

    pub fn update(&mut self, bytes: &[u8]) {
        self.inner.update(bytes);
    }

    /// The 32-byte id.
    pub fn finish(&self) -> Vec<u8> {
        self.inner.finish().0.to_vec()
    }
}

/// Encrypts a file pushed in pieces; holds at most 64 KiB of it at a time.
#[wasm_bindgen]
pub struct FileSealer {
    inner: Option<file::Sealer>,
}

#[wasm_bindgen]
impl FileSealer {
    #[wasm_bindgen(constructor)]
    pub fn new(key: &FileKey) -> Result<FileSealer, JsError> {
        Ok(FileSealer {
            inner: Some(file::Sealer::new(&key.inner).map_err(js)?),
        })
    }

    /// Sealed bytes ready so far (maybe none).
    pub fn push(&mut self, plain: &[u8]) -> Result<Vec<u8>, JsError> {
        let sealer = self.inner.as_mut().ok_or_else(finished)?;
        sealer.push(plain).map_err(js)
    }

    /// The rest, ending with the last chunk.
    pub fn finish(&mut self) -> Result<Vec<u8>, JsError> {
        let sealer = self.inner.take().ok_or_else(finished)?;
        sealer.finish().map_err(js)
    }
}

/// Decrypts a file pushed in pieces. On an error, throw away everything it returned.
#[wasm_bindgen]
pub struct FileOpener {
    inner: Option<file::Opener>,
}

#[wasm_bindgen]
impl FileOpener {
    #[wasm_bindgen(constructor)]
    pub fn new(key: &FileKey) -> Result<FileOpener, JsError> {
        Ok(FileOpener {
            inner: Some(file::Opener::new(&key.inner).map_err(js)?),
        })
    }

    pub fn push(&mut self, sealed: &[u8]) -> Result<Vec<u8>, JsError> {
        let opener = self.inner.as_mut().ok_or_else(finished)?;
        opener.push(sealed).map_err(js)
    }

    /// Checks the last chunk; throws if the file was cut short.
    pub fn finish(&mut self) -> Result<Vec<u8>, JsError> {
        let opener = self.inner.take().ok_or_else(finished)?;
        opener.finish().map_err(js)
    }
}

/// The size of a file of `plain` bytes once sealed.
#[wasm_bindgen(js_name = sealedFileLength)]
pub fn sealed_file_length(plain: f64) -> Result<f64, JsError> {
    // A JS number holds integers exactly up to 2^53.
    if !(0.0..=9_007_199_254_740_991.0).contains(&plain) || plain.fract() != 0.0 {
        return Err(js(ws_crypto::Error::BadParams));
    }
    #[allow(clippy::cast_possible_truncation, clippy::cast_sign_loss)]
    let n = plain as u64;
    #[allow(clippy::cast_precision_loss)]
    file::sealed_len(n)
        .filter(|&s| s <= 9_007_199_254_740_991)
        .map(|s| s as f64)
        .ok_or_else(|| js(ws_crypto::Error::TooLarge))
}

/// The printable recovery key: restores a person's device secret and scope keys.
///
/// (The Argon2id app lock is not here: the browser wraps its device secret with a
/// non-extractable WebCrypto key instead, so the page never grows its WASM memory by 64 MiB.)
#[wasm_bindgen]
pub struct RecoveryKey {
    inner: recovery::RecoveryKey,
}

#[wasm_bindgen]
impl RecoveryKey {
    pub fn generate() -> Result<RecoveryKey, JsError> {
        Ok(RecoveryKey {
            inner: recovery::RecoveryKey::generate().map_err(js)?,
        })
    }

    /// Reads a typed recovery key (spaces, dashes and case don't matter).
    pub fn parse(text: &str) -> Result<RecoveryKey, JsError> {
        Ok(RecoveryKey {
            inner: recovery::RecoveryKey::parse(text).map_err(js)?,
        })
    }

    /// The key to show the person, once.
    pub fn reveal(&self) -> String {
        self.inner.reveal().to_string()
    }

    pub fn wrap(&self, secret: &[u8]) -> Result<Vec<u8>, JsError> {
        self.inner.wrap(secret).map_err(js)
    }

    pub fn unwrap(&self, blob: &[u8]) -> Result<Vec<u8>, JsError> {
        Ok(self.inner.unwrap(blob).map_err(js)?.to_vec())
    }

    /// Every key in `ring`, sealed under this recovery key (for the server to keep).
    #[wasm_bindgen(js_name = sealKeyring)]
    pub fn seal_keyring(&self, ring: &Keyring) -> Result<Vec<u8>, JsError> {
        let bytes = ring.inner.to_bytes().map_err(js)?;
        self.inner.wrap(&bytes).map_err(js)
    }

    /// The pair of `sealKeyring`.
    #[wasm_bindgen(js_name = openKeyring)]
    pub fn open_keyring(&self, blob: &[u8]) -> Result<Keyring, JsError> {
        let bytes = self.inner.unwrap(blob).map_err(js)?;
        Ok(Keyring {
            inner: RustKeyring::from_bytes(&bytes).map_err(js)?,
        })
    }
}

redacted_debug!(
    Bundler,
    FileKey,
    FileIdHasher,
    FileSealer,
    FileOpener,
    RecoveryKey
);
