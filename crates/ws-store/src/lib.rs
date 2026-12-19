//! Workspace's local store, encrypted at rest.
//!
//! A store is a folder:
//!
//! ```text
//! workspace.db    SQLite through SQLCipher: every page (and the WAL) AES-256 + HMAC-SHA512
//! store.key       the database key, wrapped by the OS keyring, the passphrase, the recovery key
//! files/<random>  attachments, each STREAM-encrypted under its own key (kept in the database)
//! ```
//!
//! The database key is 256 random bits, given to SQLCipher as a raw key, so there's no
//! password KDF in the way and nothing to brute-force but the wraps in `store.key`. Attachment
//! names on disk are random, so they say nothing about which file is which.
//!
//! The tables are the core of `packages/storage-local` on main: the update log, the sync
//! outbox, attachments, settings and saved versions. Its search index and the other derived
//! tables are rebuilt from the docs, so they come with the integration.

#![forbid(unsafe_code)]

use core::fmt;
use std::{
    fs,
    io::{Read, Write},
    path::{Path, PathBuf},
};

use rusqlite::{Connection, OptionalExtension, params};
use ws_crypto::file::{self as stream, FileKey};
use zeroize::{Zeroize, Zeroizing};

pub mod vault;

pub use vault::{SlotKind, Unlock, Vault};

const DB_FILE: &str = "workspace.db";
const KEY_FILE: &str = "store.key";
const FILES_DIR: &str = "files";
/// Largest saved version once decompressed (a doc's whole state).
const MAX_VERSION_BYTES: usize = 256 * 1024 * 1024;

#[derive(Debug)]
pub enum Error {
    /// The key doesn't open this database.
    WrongKey,
    /// No way to unlock of that kind is in the key file.
    NoSuchSlot,
    /// The passphrase, recovery key or machine secret didn't open the key file.
    WrongUnlock,
    /// Too many failed unlocks: the key file was destroyed.
    Wiped,
    /// There's no key file (never made, or wiped).
    NoKeyFile,
    /// Something is already there.
    Exists,
    /// Not found.
    NotFound,
    /// The key file or an attachment isn't in a format we know, or was changed.
    Corrupt,
    Invalid(&'static str),
    Sql(rusqlite::Error),
    Io(std::io::Error),
    Crypto(ws_crypto::Error),
}

impl fmt::Display for Error {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Error::WrongKey => f.write_str("wrong key for this store"),
            Error::NoSuchSlot => f.write_str("the store can't be unlocked that way"),
            Error::WrongUnlock => f.write_str("that didn't unlock the store"),
            Error::Wiped => f.write_str("too many failed unlocks: the store's key was destroyed"),
            Error::NoKeyFile => f.write_str("the store has no key file"),
            Error::Exists => f.write_str("already exists"),
            Error::NotFound => f.write_str("not found"),
            Error::Corrupt => f.write_str("corrupt or changed data"),
            Error::Invalid(why) => f.write_str(why),
            Error::Sql(e) => write!(f, "database: {e}"),
            Error::Io(e) => write!(f, "i/o: {e}"),
            Error::Crypto(e) => write!(f, "crypto: {e}"),
        }
    }
}

impl std::error::Error for Error {}

impl From<rusqlite::Error> for Error {
    fn from(e: rusqlite::Error) -> Self {
        if let rusqlite::Error::SqliteFailure(code, _) = &e
            && code.code == rusqlite::ErrorCode::NotADatabase
        {
            return Error::WrongKey;
        }
        Error::Sql(e)
    }
}

impl From<std::io::Error> for Error {
    fn from(e: std::io::Error) -> Self {
        Error::Io(e)
    }
}

impl From<ws_crypto::Error> for Error {
    fn from(e: ws_crypto::Error) -> Self {
        match e {
            ws_crypto::Error::Decrypt | ws_crypto::Error::Malformed => Error::Corrupt,
            other => Error::Crypto(other),
        }
    }
}

pub type Result<T> = core::result::Result<T, Error>;

/// The database key: 256 random bits. Zeroized when dropped; never printed.
#[derive(Clone)]
pub struct DbKey(Zeroizing<[u8; 32]>);

impl DbKey {
    pub fn generate() -> Result<Self> {
        let mut key = Zeroizing::new([0u8; 32]);
        getrandom::fill(key.as_mut()).map_err(|_| Error::Crypto(ws_crypto::Error::Random))?;
        Ok(DbKey(key))
    }

    pub(crate) fn from_slice(bytes: &[u8]) -> Result<Self> {
        let mut key = Zeroizing::new([0u8; 32]);
        if bytes.len() != 32 {
            return Err(Error::Corrupt);
        }
        key.copy_from_slice(bytes);
        Ok(DbKey(key))
    }

    pub(crate) fn as_bytes(&self) -> &[u8; 32] {
        &self.0
    }

    /// SQLCipher's raw-key form: `x'<64 hex digits>'`, as a zeroized string.
    fn sql_literal(&self) -> Zeroizing<String> {
        let mut s = Zeroizing::new(String::with_capacity(67));
        s.push_str("x'");
        for b in self.0.iter() {
            const HEX: &[u8; 16] = b"0123456789abcdef";
            s.push(char::from(
                HEX.get(usize::from(b >> 4)).copied().unwrap_or(b'0'),
            ));
            s.push(char::from(
                HEX.get(usize::from(b & 15)).copied().unwrap_or(b'0'),
            ));
        }
        s.push('\'');
        s
    }
}

impl fmt::Debug for DbKey {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("DbKey(…)")
    }
}

/// Schema migrations, applied in order; `PRAGMA user_version` is how many have run.
const MIGRATIONS: &[&str] = &[
    // 1: the core of main's storage-local.
    "
    CREATE TABLE doc_updates (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      doc_id TEXT NOT NULL,
      data BLOB NOT NULL,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX doc_updates_doc ON doc_updates (doc_id, seq);
    CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE files (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      mime TEXT NOT NULL,
      size INTEGER NOT NULL,
      created_at INTEGER NOT NULL,
      disk_name TEXT NOT NULL UNIQUE,
      file_key BLOB NOT NULL
    );
    CREATE TABLE doc_versions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      doc_id TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      reason TEXT NOT NULL,
      state BLOB NOT NULL
    );
    CREATE INDEX doc_versions_doc ON doc_versions (doc_id, created_at);
    CREATE TABLE sync_outbox (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      doc_id TEXT NOT NULL,
      data BLOB NOT NULL
    );
    CREATE TABLE sync_files (file_id TEXT PRIMARY KEY);
    ",
];

/// A saved version of a doc.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Version {
    pub id: i64,
    pub created_at: i64,
    pub reason: String,
    pub state: Vec<u8>,
}

/// What the store knows about an attachment.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct FileInfo {
    pub id: String,
    pub name: String,
    pub mime: String,
    pub size: u64,
    pub created_at: i64,
}

/// An open, unlocked store.
pub struct Store {
    dir: PathBuf,
    db: Connection,
}

impl fmt::Debug for Store {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("Store")
            .field("dir", &self.dir)
            .finish_non_exhaustive()
    }
}

fn now() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| i64::try_from(d.as_millis()).unwrap_or(i64::MAX))
        .unwrap_or(0)
}

fn random_name() -> Result<String> {
    let mut b = [0u8; 16];
    getrandom::fill(&mut b).map_err(|_| Error::Crypto(ws_crypto::Error::Random))?;
    Ok(b.iter().map(|x| format!("{x:02x}")).collect())
}

impl Store {
    /// The key file's path in a store folder.
    pub fn key_path(dir: &Path) -> PathBuf {
        dir.join(KEY_FILE)
    }

    /// Makes a new store in `dir` (created if missing) with a fresh key and its key file.
    pub fn create(dir: &Path, unlocks: &[Unlock<'_>], wipe_after: u32) -> Result<(Store, Vault)> {
        Self::create_with(
            dir,
            unlocks,
            wipe_after,
            ws_crypto::lock::LockParams::RECOMMENDED,
        )
    }

    pub fn create_with(
        dir: &Path,
        unlocks: &[Unlock<'_>],
        wipe_after: u32,
        params: ws_crypto::lock::LockParams,
    ) -> Result<(Store, Vault)> {
        fs::create_dir_all(dir)?;
        if dir.join(DB_FILE).exists() {
            return Err(Error::Exists);
        }
        let key = DbKey::generate()?;
        let vault = Vault::create_with(&Self::key_path(dir), &key, unlocks, wipe_after, params)?;
        let store = Self::open_with_key(dir, &key)?;
        Ok((store, vault))
    }

    /// Unlocks the key file, then opens the database.
    pub fn unlock(dir: &Path, how: &Unlock<'_>) -> Result<Store> {
        let mut vault = Vault::open(&Self::key_path(dir))?;
        let key = vault.unlock(how)?;
        Self::open_with_key(dir, &key)
    }

    /// Opens (or makes) the database with a key in hand.
    pub fn open_with_key(dir: &Path, key: &DbKey) -> Result<Store> {
        fs::create_dir_all(dir.join(FILES_DIR))?;
        let path = dir.join(DB_FILE);
        let db = Connection::open(&path)?;
        // The key must come first; nothing else may touch the file before it.
        let mut sql = Zeroizing::new(String::from("PRAGMA key = \""));
        sql.push_str(&key.sql_literal());
        sql.push_str("\";");
        db.execute_batch(&sql)?;
        sql.zeroize();
        db.execute_batch(
            "PRAGMA cipher_memory_security = ON;
             PRAGMA foreign_keys = ON;
             PRAGMA secure_delete = ON;",
        )?;
        // The first read is where a wrong key shows up.
        db.query_row("SELECT count(*) FROM sqlite_master", [], |r| {
            r.get::<_, i64>(0)
        })?;
        db.pragma_update(None, "journal_mode", "WAL")?;
        db.pragma_update(None, "synchronous", "FULL")?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&path, fs::Permissions::from_mode(0o600))?;
        }
        let mut store = Store {
            dir: dir.to_owned(),
            db,
        };
        store.migrate()?;
        Ok(store)
    }

    fn migrate(&mut self) -> Result<()> {
        let done: i64 = self.db.query_row("PRAGMA user_version", [], |r| r.get(0))?;
        let done = usize::try_from(done).map_err(|_| Error::Corrupt)?;
        if done > MIGRATIONS.len() {
            return Err(Error::Invalid("the store was made by a newer version"));
        }
        for (i, sql) in MIGRATIONS.iter().enumerate().skip(done) {
            let tx = self.db.transaction()?;
            tx.execute_batch(sql)?;
            tx.pragma_update(
                None,
                "user_version",
                i64::try_from(i).unwrap_or(0).saturating_add(1),
            )?;
            tx.commit()?;
        }
        Ok(())
    }

    /// Re-encrypts the whole database under a new key. Rewrap the key file with the same key
    /// right after (`Vault::rewrap`); until then only the new key opens the store.
    pub fn rekey(&mut self, new_key: &DbKey) -> Result<()> {
        // SQLCipher can't rekey in WAL mode: switch, rekey, switch back.
        self.db.pragma_update(None, "journal_mode", "DELETE")?;
        let mut sql = Zeroizing::new(String::from("PRAGMA rekey = \""));
        sql.push_str(&new_key.sql_literal());
        sql.push_str("\";");
        self.db.execute_batch(&sql)?;
        sql.zeroize();
        self.db.pragma_update(None, "journal_mode", "WAL")?;
        Ok(())
    }

    /// `PRAGMA integrity_check` (every page decrypts and its HMAC matches).
    pub fn check(&self) -> Result<bool> {
        let r: String = self
            .db
            .query_row("PRAGMA integrity_check", [], |r| r.get(0))?;
        Ok(r == "ok")
    }

    /// Folds the WAL into the database file (on close, or before a backup).
    pub fn checkpoint(&self) -> Result<()> {
        self.db.execute_batch("PRAGMA wal_checkpoint(TRUNCATE);")?;
        Ok(())
    }

    // --- Updates and the outbox ----------------------------------------------------------

    /// Stores a local update and queues it for the server, in one transaction.
    pub fn record_local(&mut self, doc: &str, update: &[u8]) -> Result<i64> {
        let tx = self.db.transaction()?;
        tx.execute(
            "INSERT INTO doc_updates (doc_id, data, created_at) VALUES (?1, ?2, ?3)",
            params![doc, update, now()],
        )?;
        let seq = tx.last_insert_rowid();
        tx.execute(
            "INSERT INTO sync_outbox (doc_id, data) VALUES (?1, ?2)",
            params![doc, update],
        )?;
        tx.commit()?;
        Ok(seq)
    }

    /// Stores an update that came from elsewhere (no outbox entry).
    pub fn record_remote(&mut self, doc: &str, update: &[u8]) -> Result<i64> {
        self.db.execute(
            "INSERT INTO doc_updates (doc_id, data, created_at) VALUES (?1, ?2, ?3)",
            params![doc, update, now()],
        )?;
        Ok(self.db.last_insert_rowid())
    }

    pub fn updates(&self, doc: &str) -> Result<Vec<(i64, Vec<u8>)>> {
        let mut q = self
            .db
            .prepare("SELECT seq, data FROM doc_updates WHERE doc_id = ?1 ORDER BY seq")?;
        let rows = q.query_map([doc], |r| Ok((r.get(0)?, r.get(1)?)))?;
        Ok(rows.collect::<rusqlite::Result<_>>()?)
    }

    /// Replaces a doc's log with one merged update (compaction).
    pub fn replace_updates(&mut self, doc: &str, merged: &[u8]) -> Result<()> {
        let tx = self.db.transaction()?;
        tx.execute("DELETE FROM doc_updates WHERE doc_id = ?1", [doc])?;
        tx.execute(
            "INSERT INTO doc_updates (doc_id, data, created_at) VALUES (?1, ?2, ?3)",
            params![doc, merged, now()],
        )?;
        tx.commit()?;
        Ok(())
    }

    /// The oldest `limit` updates waiting for the server: `(id, doc, update)`.
    pub fn outbox(&self, limit: u32) -> Result<Vec<(i64, String, Vec<u8>)>> {
        let mut q = self
            .db
            .prepare("SELECT id, doc_id, data FROM sync_outbox ORDER BY id LIMIT ?1")?;
        let rows = q.query_map([limit], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))?;
        Ok(rows.collect::<rusqlite::Result<_>>()?)
    }

    /// The server acknowledged these.
    pub fn acked(&mut self, ids: &[i64]) -> Result<()> {
        let tx = self.db.transaction()?;
        {
            let mut del = tx.prepare("DELETE FROM sync_outbox WHERE id = ?1")?;
            for id in ids {
                del.execute([id])?;
            }
        }
        tx.commit()?;
        Ok(())
    }

    // --- Settings ------------------------------------------------------------------------

    pub fn set_setting(&self, key: &str, value: &str) -> Result<()> {
        self.db.execute(
            "INSERT INTO settings (key, value) VALUES (?1, ?2)
             ON CONFLICT (key) DO UPDATE SET value = excluded.value",
            [key, value],
        )?;
        Ok(())
    }

    pub fn setting(&self, key: &str) -> Result<Option<String>> {
        Ok(self
            .db
            .query_row("SELECT value FROM settings WHERE key = ?1", [key], |r| {
                r.get(0)
            })
            .optional()?)
    }

    // --- Versions (zstd inside the encrypted database) -----------------------------------

    pub fn save_version(&self, doc: &str, reason: &str, state: &[u8]) -> Result<i64> {
        let packed = zstd::bulk::compress(state, 3)?;
        self.db.execute(
            "INSERT INTO doc_versions (doc_id, created_at, reason, state) VALUES (?1, ?2, ?3, ?4)",
            params![doc, now(), reason, packed],
        )?;
        Ok(self.db.last_insert_rowid())
    }

    pub fn versions(&self, doc: &str) -> Result<Vec<Version>> {
        let mut q = self.db.prepare(
            "SELECT id, created_at, reason, state FROM doc_versions WHERE doc_id = ?1 ORDER BY created_at, id",
        )?;
        let rows = q.query_map([doc], |r| {
            Ok((
                r.get::<_, i64>(0)?,
                r.get::<_, i64>(1)?,
                r.get::<_, String>(2)?,
                r.get::<_, Vec<u8>>(3)?,
            ))
        })?;
        rows.map(|row| {
            let (id, created_at, reason, packed) = row?;
            let state =
                zstd::bulk::decompress(&packed, MAX_VERSION_BYTES).map_err(|_| Error::Corrupt)?;
            Ok(Version {
                id,
                created_at,
                reason,
                state,
            })
        })
        .collect()
    }

    // --- Attachments ---------------------------------------------------------------------

    /// Encrypts an attachment to `files/<random>` under a fresh key kept in the database.
    pub fn put_file(
        &mut self,
        id: &str,
        name: &str,
        mime: &str,
        content: impl Read,
    ) -> Result<FileInfo> {
        if self.file_info(id)?.is_some() {
            return Err(Error::Exists);
        }
        let key = FileKey::generate()?;
        let disk_name = random_name()?;
        let path = self.dir.join(FILES_DIR).join(&disk_name);
        let tmp = path.with_extension("part");
        let size = {
            let f = fs::File::create(&tmp)?;
            vault::restrict(&f)?;
            let mut w = std::io::BufWriter::new(f);
            let size = stream::seal_stream(&key, content, &mut w)?;
            let f = w.into_inner().map_err(|e| Error::Io(e.into_error()))?;
            f.sync_all()?;
            size
        };
        fs::rename(&tmp, &path)?;
        let info = FileInfo {
            id: id.to_owned(),
            name: name.to_owned(),
            mime: mime.to_owned(),
            size,
            created_at: now(),
        };
        let stored = self.db.execute(
            "INSERT INTO files (id, name, mime, size, created_at, disk_name, file_key)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
            params![
                info.id,
                info.name,
                info.mime,
                i64::try_from(size).map_err(|_| Error::Invalid("file too large"))?,
                info.created_at,
                disk_name,
                key_bytes(&key)?.as_slice()
            ],
        );
        if let Err(e) = stored {
            let _ = fs::remove_file(&path);
            return Err(e.into());
        }
        Ok(info)
    }

    pub fn file_info(&self, id: &str) -> Result<Option<FileInfo>> {
        Ok(self
            .db
            .query_row(
                "SELECT id, name, mime, size, created_at FROM files WHERE id = ?1",
                [id],
                |r| {
                    Ok(FileInfo {
                        id: r.get(0)?,
                        name: r.get(1)?,
                        mime: r.get(2)?,
                        size: u64::try_from(r.get::<_, i64>(3)?).unwrap_or(0),
                        created_at: r.get(4)?,
                    })
                },
            )
            .optional()?)
    }

    /// Decrypts an attachment to `out`. On [`Error::Corrupt`] what was written must be
    /// thrown away (the file on disk was changed or cut).
    pub fn read_file(&self, id: &str, out: impl Write) -> Result<u64> {
        let (disk_name, key) = self.file_secret(id)?;
        let f = fs::File::open(self.dir.join(FILES_DIR).join(disk_name))?;
        Ok(stream::open_stream(&key, std::io::BufReader::new(f), out)?)
    }

    pub fn delete_file(&mut self, id: &str) -> Result<()> {
        let (disk_name, _) = self.file_secret(id)?;
        self.db.execute("DELETE FROM files WHERE id = ?1", [id])?;
        match fs::remove_file(self.dir.join(FILES_DIR).join(disk_name)) {
            Err(e) if e.kind() != std::io::ErrorKind::NotFound => Err(e.into()),
            _ => Ok(()),
        }
    }

    fn file_secret(&self, id: &str) -> Result<(String, FileKey)> {
        let (disk_name, raw): (String, Zeroizing<Vec<u8>>) = self
            .db
            .query_row(
                "SELECT disk_name, file_key FROM files WHERE id = ?1",
                [id],
                |r| Ok((r.get(0)?, Zeroizing::new(r.get(1)?))),
            )
            .optional()?
            .ok_or(Error::NotFound)?;
        if disk_name.len() != 32 || !disk_name.bytes().all(|b| b.is_ascii_hexdigit()) {
            return Err(Error::Corrupt);
        }
        Ok((disk_name, FileKey::from_bytes(&raw)?))
    }
}

fn key_bytes(key: &FileKey) -> Result<Zeroizing<Vec<u8>>> {
    Ok(Zeroizing::new(key.to_bytes().to_vec()))
}
