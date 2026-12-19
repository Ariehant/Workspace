//! The encrypted store: what's on disk, keys, the key file, attachments, crashes.
#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::indexing_slicing,
    clippy::panic
)]

use std::{fs, path::Path, process::Command, time::Duration};

use ws_crypto::{lock::LockParams, recovery::RecoveryKey};
use ws_store::{DbKey, Error, SlotKind, Store, Unlock, Vault};

const MARKER: &[u8] = b"PLAINTEXT-MARKER-7f3a9c";
const MACHINE: [u8; 32] = [42u8; 32];

fn make(dir: &Path) -> Store {
    Store::create_with(dir, &[Unlock::Machine(&MACHINE)], 0, LockParams::MIN)
        .unwrap()
        .0
}

/// Every byte of every file under `dir`.
fn all_bytes(dir: &Path) -> Vec<(String, Vec<u8>)> {
    let mut out = Vec::new();
    for entry in fs::read_dir(dir).unwrap() {
        let path = entry.unwrap().path();
        if path.is_dir() {
            out.extend(all_bytes(&path));
        } else {
            out.push((path.display().to_string(), fs::read(&path).unwrap()));
        }
    }
    out
}

fn assert_no_marker(dir: &Path) {
    for (name, bytes) in all_bytes(dir) {
        assert!(
            !bytes.windows(MARKER.len()).any(|w| w == MARKER),
            "plaintext found in {name}"
        );
    }
}

fn fill(store: &mut Store) {
    let mut big = MARKER.repeat(1000);
    big.extend_from_slice(b"end");
    store.record_local("doc-1", &big).unwrap();
    store.record_remote("doc-2", MARKER).unwrap();
    store
        .set_setting("note", std::str::from_utf8(MARKER).unwrap())
        .unwrap();
    store.save_version("doc-1", "manual", &big).unwrap();
    store
        .put_file("file-1", "photo.png", "image/png", &big[..])
        .unwrap();
}

#[test]
fn nothing_readable_reaches_the_disk() {
    let dir = tempfile::tempdir().unwrap();
    let mut store = make(dir.path());
    fill(&mut store);
    // While open: the WAL holds the recent pages, encrypted too.
    assert!(dir.path().join("workspace.db-wal").exists());
    assert_no_marker(dir.path());
    store.checkpoint().unwrap();
    drop(store);
    assert_no_marker(dir.path());
    // And it all reads back.
    let store = Store::unlock(dir.path(), &Unlock::Machine(&MACHINE)).unwrap();
    assert!(store.check().unwrap());
    assert_eq!(store.updates("doc-2").unwrap()[0].1, MARKER);
    assert_eq!(store.setting("note").unwrap().unwrap().as_bytes(), MARKER);
    assert!(
        store.versions("doc-1").unwrap()[0]
            .state
            .starts_with(MARKER)
    );
    let mut back = Vec::new();
    store.read_file("file-1", &mut back).unwrap();
    assert!(back.starts_with(MARKER) && back.ends_with(b"end"));
}

#[test]
fn the_wrong_key_opens_nothing() {
    let dir = tempfile::tempdir().unwrap();
    drop(make(dir.path()));
    assert!(matches!(
        Store::open_with_key(dir.path(), &DbKey::generate().unwrap()),
        Err(Error::WrongKey)
    ));
    assert!(matches!(
        Store::unlock(dir.path(), &Unlock::Machine(&[1u8; 32])),
        Err(Error::WrongUnlock)
    ));
    assert!(matches!(
        Store::unlock(dir.path(), &Unlock::Passphrase(b"x")),
        Err(Error::NoSuchSlot)
    ));
    // A plain SQLite can't read it either: the header isn't SQLite's.
    let head = fs::read(dir.path().join("workspace.db")).unwrap();
    assert!(!head.starts_with(b"SQLite format 3"));
}

#[test]
fn rekey_moves_the_store_to_a_new_key() {
    let dir = tempfile::tempdir().unwrap();
    let key_path = Store::key_path(dir.path());
    let mut store = make(dir.path());
    store.record_local("d", b"before").unwrap();
    let new_key = DbKey::generate().unwrap();
    store.rekey(&new_key).unwrap();
    store.record_local("d", b"after").unwrap();
    drop(store);

    // The old key file no longer opens it…
    assert!(matches!(
        Store::unlock(dir.path(), &Unlock::Machine(&MACHINE)),
        Err(Error::WrongKey)
    ));
    // …until it's rewrapped with the new key.
    let mut vault = Vault::open(&key_path).unwrap();
    vault
        .rewrap(&new_key, &[Unlock::Machine(&MACHINE)])
        .unwrap();
    let store = Store::unlock(dir.path(), &Unlock::Machine(&MACHINE)).unwrap();
    assert_eq!(store.updates("d").unwrap().len(), 2);
    assert!(store.check().unwrap());
}

#[test]
fn the_key_file_opens_any_of_its_ways() {
    let dir = tempfile::tempdir().unwrap();
    let recovery = RecoveryKey::generate().unwrap();
    let (store, vault) = Store::create_with(
        dir.path(),
        &[
            Unlock::Machine(&MACHINE),
            Unlock::Passphrase(b"hunter2 but longer"),
            Unlock::Recovery(&recovery),
        ],
        0,
        LockParams::MIN,
    )
    .unwrap();
    store.set_setting("k", "v").unwrap();
    drop(store);
    assert_eq!(
        vault.kinds(),
        vec![SlotKind::Machine, SlotKind::Passphrase, SlotKind::Recovery]
    );

    for how in [
        Unlock::Machine(&MACHINE),
        Unlock::Passphrase(b"hunter2 but longer"),
        Unlock::Recovery(&RecoveryKey::parse(&recovery.reveal()).unwrap()),
    ] {
        let store = Store::unlock(dir.path(), &how).unwrap();
        assert_eq!(store.setting("k").unwrap().as_deref(), Some("v"));
    }

    // Changing the passphrase: drop the old way, add the new one.
    let mut vault = Vault::open(&Store::key_path(dir.path())).unwrap();
    let key = vault.unlock(&Unlock::Machine(&MACHINE)).unwrap();
    vault.remove(SlotKind::Passphrase).unwrap();
    vault
        .add(&key, &Unlock::Passphrase(b"a new passphrase"))
        .unwrap();
    assert!(matches!(
        Store::unlock(dir.path(), &Unlock::Passphrase(b"hunter2 but longer")),
        Err(Error::WrongUnlock)
    ));
    Store::unlock(dir.path(), &Unlock::Passphrase(b"a new passphrase")).unwrap();
    // The last way can't be removed.
    let mut only = Vault::open(&Store::key_path(dir.path())).unwrap();
    only.remove(SlotKind::Machine).unwrap();
    only.remove(SlotKind::Recovery).unwrap();
    assert!(matches!(
        only.remove(SlotKind::Passphrase),
        Err(Error::Invalid(_))
    ));
}

#[test]
fn too_many_failures_destroy_the_key() {
    let dir = tempfile::tempdir().unwrap();
    Store::create_with(
        dir.path(),
        &[Unlock::Passphrase(b"right one")],
        3,
        LockParams::MIN,
    )
    .unwrap();
    let key_path = Store::key_path(dir.path());

    // A success resets the count.
    assert!(matches!(
        Store::unlock(dir.path(), &Unlock::Passphrase(b"no")),
        Err(Error::WrongUnlock)
    ));
    assert_eq!(Vault::open(&key_path).unwrap().failures(), 1);
    Store::unlock(dir.path(), &Unlock::Passphrase(b"right one")).unwrap();
    assert_eq!(Vault::open(&key_path).unwrap().failures(), 0);

    assert!(matches!(
        Store::unlock(dir.path(), &Unlock::Passphrase(b"a")),
        Err(Error::WrongUnlock)
    ));
    assert!(matches!(
        Store::unlock(dir.path(), &Unlock::Passphrase(b"b")),
        Err(Error::WrongUnlock)
    ));
    assert!(matches!(
        Store::unlock(dir.path(), &Unlock::Passphrase(b"c")),
        Err(Error::Wiped)
    ));
    assert!(!key_path.exists());
    // Even the right passphrase can't help now.
    assert!(matches!(
        Store::unlock(dir.path(), &Unlock::Passphrase(b"right one")),
        Err(Error::NoKeyFile)
    ));
}

#[test]
fn key_files_are_checked() {
    let dir = tempfile::tempdir().unwrap();
    Store::create_with(dir.path(), &[Unlock::Machine(&MACHINE)], 0, LockParams::MIN).unwrap();
    let key_path = Store::key_path(dir.path());
    let good = fs::read(&key_path).unwrap();
    for n in [0, 4, 5, 13, good.len() - 1] {
        fs::write(&key_path, &good[..n]).unwrap();
        assert!(
            matches!(Vault::open(&key_path), Err(Error::Corrupt)),
            "cut at {n}"
        );
    }
    let mut longer = good.clone();
    longer.push(0);
    fs::write(&key_path, &longer).unwrap();
    assert!(matches!(Vault::open(&key_path), Err(Error::Corrupt)));
    // A flipped bit in the wrapped key: the unlock fails rather than giving a wrong key.
    let mut flipped = good.clone();
    let last = flipped.len() - 3;
    flipped[last] ^= 1;
    fs::write(&key_path, &flipped).unwrap();
    assert!(matches!(
        Store::unlock(dir.path(), &Unlock::Machine(&MACHINE)),
        Err(Error::WrongUnlock)
    ));
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::write(&key_path, &good).unwrap();
        let mut v = Vault::open(&key_path).unwrap();
        v.unlock(&Unlock::Machine(&MACHINE)).unwrap();
        assert!(matches!(
            v.remove(SlotKind::Passphrase),
            Err(Error::NoSuchSlot)
        ));
        let key = v.unlock(&Unlock::Machine(&MACHINE)).unwrap();
        v.add(&key, &Unlock::Machine(&[9u8; 32])).unwrap();
        let mode = fs::metadata(&key_path).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o600);
        let db_mode = fs::metadata(dir.path().join("workspace.db"))
            .unwrap()
            .permissions()
            .mode()
            & 0o777;
        assert_eq!(db_mode, 0o600);
    }
}

#[test]
fn attachments_are_encrypted_and_checked() {
    let dir = tempfile::tempdir().unwrap();
    let mut store = make(dir.path());
    let content: Vec<u8> = (0..300_000u32).map(|i| (i % 251) as u8).collect();
    let info = store
        .put_file("f", "big.bin", "application/octet-stream", &content[..])
        .unwrap();
    assert_eq!(info.size, content.len() as u64);
    assert!(matches!(
        store.put_file("f", "again", "x", &b""[..]),
        Err(Error::Exists)
    ));

    // On disk: one file with a random name, not named after the id.
    let files: Vec<_> = fs::read_dir(dir.path().join("files"))
        .unwrap()
        .map(|e| e.unwrap().path())
        .collect();
    assert_eq!(files.len(), 1);
    let disk = &files[0];
    assert_eq!(disk.file_name().unwrap().len(), 32);
    let mut out = Vec::new();
    store.read_file("f", &mut out).unwrap();
    assert_eq!(out, content);

    // A changed byte on disk is caught.
    let mut bytes = fs::read(disk).unwrap();
    bytes[100_000] ^= 0x10;
    fs::write(disk, &bytes).unwrap();
    assert!(matches!(
        store.read_file("f", &mut Vec::new()),
        Err(Error::Corrupt)
    ));
    // As is a cut-off file.
    bytes[100_000] ^= 0x10;
    fs::write(disk, &bytes[..bytes.len() - 100]).unwrap();
    assert!(matches!(
        store.read_file("f", &mut Vec::new()),
        Err(Error::Corrupt)
    ));

    store.delete_file("f").unwrap();
    assert!(store.file_info("f").unwrap().is_none());
    assert_eq!(fs::read_dir(dir.path().join("files")).unwrap().count(), 0);
    assert!(matches!(
        store.read_file("f", &mut Vec::new()),
        Err(Error::NotFound)
    ));
}

#[test]
fn outbox_and_compaction() {
    let dir = tempfile::tempdir().unwrap();
    let mut store = make(dir.path());
    for i in 0..5u8 {
        store.record_local("d", &[i]).unwrap();
    }
    let queued = store.outbox(3).unwrap();
    assert_eq!(queued.len(), 3);
    store
        .acked(&queued.iter().map(|q| q.0).collect::<Vec<_>>())
        .unwrap();
    assert_eq!(store.outbox(10).unwrap().len(), 2);
    store.replace_updates("d", b"merged").unwrap();
    assert_eq!(store.updates("d").unwrap().len(), 1);
    // Compaction doesn't touch what's still owed to the server.
    assert_eq!(store.outbox(10).unwrap().len(), 2);
}

/// Killed mid-write (kill -9, like a power cut for the process): the store opens, every page
/// checks out, and each transaction is there whole or not at all.
#[test]
fn a_kill_mid_write_leaves_a_whole_store() {
    let dir = tempfile::tempdir().unwrap();
    drop(make(dir.path()));
    let mut child = Command::new(std::env::current_exe().unwrap())
        .args(["--exact", "crash_writer", "--ignored", "--nocapture"])
        .env("WS_STORE_CRASH_DIR", dir.path())
        .spawn()
        .unwrap();
    // Let it get going (it writes as fast as it can), then kill it without warning.
    let started = std::time::Instant::now();
    loop {
        std::thread::sleep(Duration::from_millis(50));
        let wal = dir.path().join("workspace.db-wal");
        if wal.exists()
            && fs::metadata(&wal)
                .map(|m| m.len() > 200_000)
                .unwrap_or(false)
        {
            break;
        }
        assert!(
            started.elapsed() < Duration::from_secs(60),
            "the writer never got going"
        );
    }
    std::thread::sleep(Duration::from_millis(300));
    child.kill().unwrap(); // SIGKILL on Unix
    child.wait().unwrap();

    let store = Store::unlock(dir.path(), &Unlock::Machine(&MACHINE)).unwrap();
    assert!(store.check().unwrap());
    let logged = store.updates("crash").unwrap().len();
    let queued = store.outbox(u32::MAX).unwrap().len();
    assert!(logged > 10, "only {logged} writes landed");
    assert_eq!(logged, queued, "a transaction was split");
}

/// The writer `a_kill_mid_write_leaves_a_whole_store` runs and kills.
#[test]
#[ignore = "run by a_kill_mid_write_leaves_a_whole_store"]
fn crash_writer() {
    let Some(dir) = std::env::var_os("WS_STORE_CRASH_DIR") else {
        return;
    };
    let mut store = Store::unlock(Path::new(&dir), &Unlock::Machine(&MACHINE)).unwrap();
    let payload = vec![0xabu8; 4096];
    loop {
        store.record_local("crash", &payload).unwrap();
    }
}
