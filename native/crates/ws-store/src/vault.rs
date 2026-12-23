//! The store's key file (`store.key`): one random database key, wrapped several ways, so
//! any one of them can open the store.
//!
//! - **Machine**: under a secret the OS keeps for the app (the keyring, or Electron
//!   `safeStorage`). The everyday unlock, with no prompt.
//! - **Passphrase**: the app lock (Argon2id, via `ws_crypto::lock`).
//! - **Recovery**: the printable recovery key.
//!
//! ```text
//! "WSKV" | u8 version (1)
//! u32 failed unlocks | u32 wipe after (0: never)
//! u8 slot count, then per slot: u8 kind | u32 length | wrapped key
//! ```
//!
//! The failure counter is plain on disk: someone with the disk can reset it, but they can't
//! make guesses any faster than Argon2id allows. It stops guessing through the app (someone
//! at an unlocked computer, a script driving the UI). After too many failures the file is
//! overwritten and deleted: without it the database can't be opened by anyone (crypto-shred).

use std::{
    fs,
    io::Write,
    path::{Path, PathBuf},
};

use ws_crypto::{
    keywrap,
    lock::{self, LockParams},
    recovery::RecoveryKey,
};
use zeroize::Zeroizing;

use crate::{DbKey, Error, Result};

const MAGIC: &[u8; 4] = b"WSKV";
const VERSION: u8 = 1;
const MACHINE_CONTEXT: &[u8] = b"workspace store db key";
/// Most slots a key file holds.
const MAX_SLOTS: usize = 16;
/// Largest wrapped key accepted (the wraps are well under 200 bytes).
const MAX_SLOT_BYTES: usize = 4096;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SlotKind {
    Machine = 1,
    Passphrase = 2,
    Recovery = 3,
}

impl SlotKind {
    fn from_byte(b: u8) -> Result<Self> {
        match b {
            1 => Ok(SlotKind::Machine),
            2 => Ok(SlotKind::Passphrase),
            3 => Ok(SlotKind::Recovery),
            _ => Err(Error::Corrupt),
        }
    }
}

/// A way to unlock (or to add as a slot).
#[derive(Debug)]
pub enum Unlock<'a> {
    Machine(&'a [u8; 32]),
    Passphrase(&'a [u8]),
    Recovery(&'a RecoveryKey),
}

impl Unlock<'_> {
    fn kind(&self) -> SlotKind {
        match self {
            Unlock::Machine(_) => SlotKind::Machine,
            Unlock::Passphrase(_) => SlotKind::Passphrase,
            Unlock::Recovery(_) => SlotKind::Recovery,
        }
    }

    fn wrap(&self, key: &DbKey, params: LockParams) -> Result<Vec<u8>> {
        Ok(match self {
            Unlock::Machine(secret) => keywrap::wrap(secret, MACHINE_CONTEXT, key.as_bytes())?,
            Unlock::Passphrase(p) => lock::wrap(p, key.as_bytes(), params)?,
            Unlock::Recovery(r) => r.wrap(key.as_bytes())?,
        })
    }

    fn try_open(&self, blob: &[u8]) -> Result<Zeroizing<Vec<u8>>> {
        Ok(match self {
            Unlock::Machine(secret) => keywrap::unwrap(secret, MACHINE_CONTEXT, blob)?,
            Unlock::Passphrase(p) => lock::unwrap(p, blob)?,
            Unlock::Recovery(r) => r.unwrap(blob)?,
        })
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
struct Slot {
    kind: SlotKind,
    blob: Vec<u8>,
}

/// An open key file.
#[derive(Debug)]
pub struct Vault {
    path: PathBuf,
    failures: u32,
    wipe_after: u32,
    slots: Vec<Slot>,
    params: LockParams,
}

impl Vault {
    /// Makes a key file for `key` with the given unlocks. `wipe_after`: failed unlocks before
    /// the file is destroyed (0 for never).
    pub fn create(
        path: &Path,
        key: &DbKey,
        unlocks: &[Unlock<'_>],
        wipe_after: u32,
    ) -> Result<Self> {
        Self::create_with(path, key, unlocks, wipe_after, LockParams::RECOMMENDED)
    }

    /// As [`Vault::create`], with explicit passphrase settings.
    pub fn create_with(
        path: &Path,
        key: &DbKey,
        unlocks: &[Unlock<'_>],
        wipe_after: u32,
        params: LockParams,
    ) -> Result<Self> {
        if path.exists() {
            return Err(Error::Exists);
        }
        if unlocks.is_empty() || unlocks.len() > MAX_SLOTS {
            return Err(Error::Invalid("a key file needs 1 to 16 ways to unlock"));
        }
        let slots = unlocks
            .iter()
            .map(|u| {
                Ok(Slot {
                    kind: u.kind(),
                    blob: u.wrap(key, params)?,
                })
            })
            .collect::<Result<Vec<_>>>()?;
        let vault = Vault {
            path: path.to_owned(),
            failures: 0,
            wipe_after,
            slots,
            params,
        };
        vault.save()?;
        Ok(vault)
    }

    pub fn open(path: &Path) -> Result<Self> {
        let bytes = match fs::read(path) {
            Ok(b) => b,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Err(Error::NoKeyFile),
            Err(e) => return Err(e.into()),
        };
        let mut r = Reader(&bytes);
        if r.take(4)? != MAGIC || r.u8()? != VERSION {
            return Err(Error::Corrupt);
        }
        let failures = r.u32()?;
        let wipe_after = r.u32()?;
        let count = usize::from(r.u8()?);
        if count == 0 || count > MAX_SLOTS {
            return Err(Error::Corrupt);
        }
        let mut slots = Vec::with_capacity(count);
        for _ in 0..count {
            let kind = SlotKind::from_byte(r.u8()?)?;
            let len = usize::try_from(r.u32()?).map_err(|_| Error::Corrupt)?;
            if len > MAX_SLOT_BYTES {
                return Err(Error::Corrupt);
            }
            slots.push(Slot {
                kind,
                blob: r.take(len)?.to_vec(),
            });
        }
        if !r.0.is_empty() {
            return Err(Error::Corrupt);
        }
        Ok(Vault {
            path: path.to_owned(),
            failures,
            wipe_after,
            slots,
            params: LockParams::RECOMMENDED,
        })
    }

    pub fn failures(&self) -> u32 {
        self.failures
    }

    pub fn kinds(&self) -> Vec<SlotKind> {
        self.slots.iter().map(|s| s.kind).collect()
    }

    /// Tries every slot of the unlock's kind. A failure is counted (and saved) before this
    /// returns; reaching the limit destroys the key file and returns [`Error::Wiped`].
    pub fn unlock(&mut self, how: &Unlock<'_>) -> Result<DbKey> {
        let mut tried = false;
        for slot in self.slots.iter().filter(|s| s.kind == how.kind()) {
            tried = true;
            if let Ok(raw) = how.try_open(&slot.blob) {
                let key = DbKey::from_slice(&raw)?;
                if self.failures != 0 {
                    self.failures = 0;
                    self.save()?;
                }
                return Ok(key);
            }
        }
        if !tried {
            return Err(Error::NoSuchSlot);
        }
        self.failures = self.failures.saturating_add(1);
        if self.wipe_after != 0 && self.failures >= self.wipe_after {
            self.wipe()?;
            return Err(Error::Wiped);
        }
        self.save()?;
        Err(Error::WrongUnlock)
    }

    /// Adds a way to unlock (the key comes from an unlock that just worked).
    pub fn add(&mut self, key: &DbKey, how: &Unlock<'_>) -> Result<()> {
        if self.slots.len() >= MAX_SLOTS {
            return Err(Error::Invalid("a key file holds at most 16 ways to unlock"));
        }
        self.slots.push(Slot {
            kind: how.kind(),
            blob: how.wrap(key, self.params)?,
        });
        self.save()
    }

    /// Removes every way to unlock of one kind (say, an old passphrase before adding the
    /// new one). The last remaining way can't be removed.
    pub fn remove(&mut self, kind: SlotKind) -> Result<()> {
        if !self.slots.iter().any(|s| s.kind == kind) {
            return Err(Error::NoSuchSlot);
        }
        let left = self.slots.iter().filter(|s| s.kind != kind).count();
        if left == 0 {
            return Err(Error::Invalid("the key file would have no way to unlock"));
        }
        self.slots.retain(|s| s.kind != kind);
        self.save()
    }

    /// Replaces every slot with ones for `key` (after [`crate::Store::rekey`]).
    pub fn rewrap(&mut self, key: &DbKey, unlocks: &[Unlock<'_>]) -> Result<()> {
        if unlocks.is_empty() || unlocks.len() > MAX_SLOTS {
            return Err(Error::Invalid("a key file needs 1 to 16 ways to unlock"));
        }
        self.slots = unlocks
            .iter()
            .map(|u| {
                Ok(Slot {
                    kind: u.kind(),
                    blob: u.wrap(key, self.params)?,
                })
            })
            .collect::<Result<Vec<_>>>()?;
        self.failures = 0;
        self.save()
    }

    fn encode(&self) -> Result<Vec<u8>> {
        let mut out = Vec::new();
        out.extend_from_slice(MAGIC);
        out.push(VERSION);
        out.extend_from_slice(&self.failures.to_be_bytes());
        out.extend_from_slice(&self.wipe_after.to_be_bytes());
        out.push(u8::try_from(self.slots.len()).map_err(|_| Error::Corrupt)?);
        for slot in &self.slots {
            out.push(slot.kind as u8);
            out.extend_from_slice(
                &u32::try_from(slot.blob.len())
                    .map_err(|_| Error::Corrupt)?
                    .to_be_bytes(),
            );
            out.extend_from_slice(&slot.blob);
        }
        Ok(out)
    }

    /// Writes a temporary file, syncs it, renames it over the old one, syncs the directory:
    /// a crash leaves the old file or the new one, never half of either.
    fn save(&self) -> Result<()> {
        write_atomic(&self.path, &self.encode()?)
    }

    /// Overwrites the key file with zeros, syncs, and deletes it.
    fn wipe(&mut self) -> Result<()> {
        if let Ok(meta) = fs::metadata(&self.path) {
            let zeros = vec![0u8; usize::try_from(meta.len()).unwrap_or(0)];
            let mut f = fs::OpenOptions::new().write(true).open(&self.path)?;
            f.write_all(&zeros)?;
            f.sync_all()?;
        }
        fs::remove_file(&self.path)?;
        sync_dir(&self.path);
        self.slots.clear();
        Ok(())
    }
}

pub(crate) fn write_atomic(path: &Path, bytes: &[u8]) -> Result<()> {
    let tmp = path.with_extension("tmp");
    {
        let mut f = fs::File::create(&tmp)?;
        restrict(&f)?;
        f.write_all(bytes)?;
        f.sync_all()?;
    }
    fs::rename(&tmp, path)?;
    sync_dir(path);
    Ok(())
}

/// Owner-only permissions (0600) on Unix.
pub(crate) fn restrict(f: &fs::File) -> Result<()> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        f.set_permissions(fs::Permissions::from_mode(0o600))?;
    }
    #[cfg(not(unix))]
    let _ = f;
    Ok(())
}

fn sync_dir(path: &Path) {
    #[cfg(unix)]
    if let Some(dir) = path.parent() {
        // Best effort: some filesystems refuse to sync directories.
        let _ = fs::File::open(dir).and_then(|d| d.sync_all());
    }
    #[cfg(not(unix))]
    let _ = path;
}

struct Reader<'a>(&'a [u8]);

impl<'a> Reader<'a> {
    fn take(&mut self, n: usize) -> Result<&'a [u8]> {
        let (head, rest) = self.0.split_at_checked(n).ok_or(Error::Corrupt)?;
        self.0 = rest;
        Ok(head)
    }
    fn u8(&mut self) -> Result<u8> {
        self.take(1)?.first().copied().ok_or(Error::Corrupt)
    }
    fn u32(&mut self) -> Result<u32> {
        Ok(u32::from_be_bytes(
            self.take(4)?.try_into().map_err(|_| Error::Corrupt)?,
        ))
    }
}
