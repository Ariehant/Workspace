//! Workspace's E2E crypto and protocol checks for the web app, as WASM: the same code the
//! desktop and hub run natively, built for `wasm32-unknown-unknown` with wasm-bindgen.
//! Randomness comes from `crypto.getRandomValues`. Secrets stay in WASM memory (zeroized
//! when the object is freed: call `.free()` when done, as finalizers aren't guaranteed);
//! a scope key's raw bytes never reach JavaScript. Errors are thrown with a stable code at
//! the start of the message, like `WS_BAD_SIGNATURE: bad signature`.

use wasm_bindgen::prelude::*;
use ws_crypto::{
    DeviceKeys, DevicePublic, Keyring as RustKeyring, ScopeKey as RustScopeKey, envelope, update,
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
