//! Scope keys: one random key per access scope and epoch, and a keyring of them.

use core::fmt;
use std::collections::BTreeMap;

use zeroize::{Zeroize, ZeroizeOnDrop, Zeroizing};

use crate::{Error, MAX_ID_BYTES, Result, random, subkey};

/// The key for one scope in one epoch. Zeroized when dropped; never printed.
#[derive(Clone, Zeroize, ZeroizeOnDrop)]
pub struct ScopeKey {
    #[zeroize(skip)]
    scope: String,
    #[zeroize(skip)]
    epoch: u32,
    key: [u8; 32],
}

impl ScopeKey {
    /// A fresh key: for a new scope (epoch 0), or the next epoch after someone lost access.
    pub fn generate(scope: &str, epoch: u32) -> Result<Self> {
        Self::from_parts(scope, epoch, random()?)
    }

    pub(crate) fn from_parts(scope: &str, epoch: u32, key: [u8; 32]) -> Result<Self> {
        if scope.is_empty() || scope.len() > MAX_ID_BYTES {
            return Err(Error::Malformed);
        }
        Ok(ScopeKey {
            scope: scope.to_owned(),
            epoch,
            key,
        })
    }

    /// The key for the next epoch (a fresh random key, not derived from this one, so a
    /// removed member who kept this key learns nothing about the next).
    pub fn rotate(&self) -> Result<Self> {
        let epoch = self.epoch.checked_add(1).ok_or(Error::TooLarge)?;
        Self::generate(&self.scope, epoch)
    }

    pub fn scope(&self) -> &str {
        &self.scope
    }

    pub fn epoch(&self) -> u32 {
        self.epoch
    }

    pub(crate) fn raw(&self) -> &[u8; 32] {
        &self.key
    }

    /// One subkey per purpose, so no key is used for two things.
    pub(crate) fn derive(&self, purpose: &[u8]) -> Result<Zeroizing<[u8; 32]>> {
        subkey(&self.key, purpose)
    }
}

impl fmt::Debug for ScopeKey {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("ScopeKey")
            .field("scope", &self.scope)
            .field("epoch", &self.epoch)
            .finish_non_exhaustive()
    }
}

/// The scope keys a device holds, by scope and epoch. Old epochs stay, to read old updates.
#[derive(Debug, Default, Clone)]
pub struct Keyring {
    keys: BTreeMap<(String, u32), ScopeKey>,
}

impl Keyring {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn insert(&mut self, key: ScopeKey) {
        self.keys.insert((key.scope.clone(), key.epoch), key);
    }

    pub fn get(&self, scope: &str, epoch: u32) -> Option<&ScopeKey> {
        self.keys.get(&(scope.to_owned(), epoch))
    }

    /// The newest epoch's key for a scope: what new updates are sealed with.
    pub fn current(&self, scope: &str) -> Option<&ScopeKey> {
        self.keys
            .range((scope.to_owned(), 0)..=(scope.to_owned(), u32::MAX))
            .next_back()
            .map(|(_, k)| k)
    }

    /// Forgets a whole scope (access to it was lost).
    pub fn remove_scope(&mut self, scope: &str) {
        self.keys.retain(|(s, _), _| s != scope);
    }

    pub fn len(&self) -> usize {
        self.keys.len()
    }

    pub fn is_empty(&self) -> bool {
        self.keys.is_empty()
    }

    /// Every key, for a backup that is encrypted straight away (the recovery key or the app
    /// lock wraps it). The bytes are secret and zeroized when dropped.
    ///
    /// `u8 version | u32 count | (u16 scope length, scope | u32 epoch | 32 key)*`
    pub fn to_bytes(&self) -> Result<Zeroizing<Vec<u8>>> {
        let mut out = crate::bytes::Out::default();
        out.u8(KEYRING_VERSION);
        out.u32(u32::try_from(self.keys.len()).map_err(|_| Error::TooLarge)?);
        for key in self.keys.values() {
            out.id(&key.scope)?;
            out.u32(key.epoch);
            out.raw(&key.key);
        }
        Ok(Zeroizing::new(core::mem::take(&mut out.0)))
    }

    /// The pair of [`Keyring::to_bytes`].
    pub fn from_bytes(bytes: &[u8]) -> Result<Self> {
        let mut r = crate::bytes::In::new(bytes);
        if r.u8()? != KEYRING_VERSION {
            return Err(Error::Unsupported);
        }
        let count = r.u32()?;
        // Each key takes at least 2 + 1 + 4 + 32 bytes: refuse a count the input can't hold
        // before looping on it.
        if usize::try_from(count).map_err(|_| Error::Malformed)? > r.remaining() / 39 {
            return Err(Error::Malformed);
        }
        let mut ring = Keyring::new();
        for _ in 0..count {
            let scope = r.id()?;
            let epoch = r.u32()?;
            let key: [u8; 32] = r.array()?;
            ring.insert(ScopeKey::from_parts(scope, epoch, key)?);
        }
        r.end()?;
        Ok(ring)
    }
}

const KEYRING_VERSION: u8 = 1;
