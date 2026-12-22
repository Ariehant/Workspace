//! The hub's logs in the encrypted store.
#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::indexing_slicing,
    clippy::panic
)]

use std::{fs, path::Path};

use ws_crypto::lock::LockParams;
use ws_store::{Error, FROM_SERVER, NewHubRow, Store, Unlock, seal_file};

const MACHINE: [u8; 32] = [7u8; 32];
const MARKER: &[u8] = b"HUB-PLAINTEXT-MARKER-51c2";

fn make(dir: &Path) -> Store {
    Store::create_with(dir, &[Unlock::Machine(&MACHINE)], 0, LockParams::MIN)
        .unwrap()
        .0
}

fn row<'a>(doc: &'a str, data: &'a [u8], device: Option<&'a str>) -> NewHubRow<'a> {
    NewHubRow {
        doc_id: doc,
        data,
        device_id: device,
    }
}

#[test]
fn logs_are_gapless_per_workspace_and_survive_a_restart() {
    let dir = tempfile::tempdir().unwrap();
    let mut s = make(dir.path());
    assert!(matches!(
        s.hub_append("w", &[row("d", b"x", None)]),
        Err(Error::NotFound)
    ));
    assert!(s.hub_ensure_workspace("w", "Work").unwrap());
    assert!(!s.hub_ensure_workspace("w", "").unwrap());
    s.hub_ensure_workspace("v", "Other").unwrap();

    let seqs = s
        .hub_append("w", &[row("a", b"1", Some("dev")), row("b", b"2", None)])
        .unwrap();
    assert_eq!(seqs, vec![1, 2]);
    assert_eq!(s.hub_append("v", &[row("a", b"z", None)]).unwrap(), vec![1]);
    assert_eq!(s.hub_append("w", &[row("a", b"3", None)]).unwrap(), vec![3]);
    assert!(s.hub_append("w", &[]).unwrap().is_empty());

    let rows = s.hub_since("w", 1, 10).unwrap();
    assert_eq!(
        rows.iter()
            .map(|r| (r.seq, r.doc_id.as_str()))
            .collect::<Vec<_>>(),
        vec![(2, "b"), (3, "a")]
    );
    assert_eq!(s.hub_since("w", 0, 1).unwrap().len(), 1);
    assert_eq!(s.hub_latest("w").unwrap(), 3);
    assert_eq!(s.hub_latest("nope").unwrap(), 0);
    assert_eq!(
        s.hub_doc_rows("w", "a").unwrap(),
        vec![b"1".to_vec(), b"3".to_vec()]
    );

    let names: Vec<_> = s
        .hub_workspaces()
        .unwrap()
        .into_iter()
        .map(|w| (w.id, w.name, w.latest))
        .collect();
    assert_eq!(
        names,
        vec![
            ("w".into(), "Work".into(), 3),
            ("v".into(), "Other".into(), 1)
        ]
    );
    drop(s);

    let s = Store::unlock(dir.path(), &Unlock::Machine(&MACHINE)).unwrap();
    assert_eq!(s.hub_latest("w").unwrap(), 3);
    assert_eq!(
        s.hub_since("w", 0, 10).unwrap()[0].device_id.as_deref(),
        Some("dev")
    );
}

#[test]
fn replacing_a_doc_moves_it_to_a_new_seq() {
    let dir = tempfile::tempdir().unwrap();
    let mut s = make(dir.path());
    s.hub_ensure_workspace("w", "").unwrap();
    s.hub_append(
        "w",
        &[
            row("a", b"1", None),
            row("b", b"2", None),
            row("a", b"3", None),
        ],
    )
    .unwrap();
    assert_eq!(s.hub_replace_doc("w", "a", b"13", None).unwrap(), 4);
    let rows = s.hub_since("w", 0, 10).unwrap();
    assert_eq!(
        rows.iter()
            .map(|r| (r.seq, r.doc_id.as_str(), r.data.as_slice()))
            .collect::<Vec<_>>(),
        vec![(2, "b", &b"2"[..]), (4, "a", &b"13"[..])]
    );
    // New rows still come after it: the log never reuses a seq.
    assert_eq!(s.hub_append("w", &[row("c", b"x", None)]).unwrap(), vec![5]);
    s.hub_drop_docs("w", &["b", "c"]).unwrap();
    assert_eq!(s.hub_since("w", 0, 10).unwrap().len(), 1);
    assert_eq!(s.hub_latest("w").unwrap(), 5);
}

#[test]
fn compaction_waits_for_the_server_to_have_everything() {
    let dir = tempfile::tempdir().unwrap();
    let mut s = make(dir.path());
    s.hub_ensure_workspace("w", "").unwrap();
    for _ in 0..3 {
        s.hub_append(
            "w",
            &[row("a", b"x", None), row("b", b"y", Some(FROM_SERVER))],
        )
        .unwrap();
    }
    // A local workspace: any doc with enough rows.
    assert_eq!(s.hub_compactable("w", 3).unwrap(), vec!["a", "b"]);
    assert!(s.hub_compactable("w", 4).unwrap().is_empty());

    // Synced with a server: only docs with nothing left to send.
    s.hub_set_upstream("w", Some("https://example.test"))
        .unwrap();
    assert_eq!(s.hub_compactable("w", 3).unwrap(), vec!["b"]);
    assert_eq!(s.hub_unsent("w", 10).unwrap().len(), 3);
    s.hub_set_pushed("w", 6).unwrap();
    s.hub_set_pushed("w", 2).unwrap(); // never goes back
    assert_eq!(s.hub_upstream("w").unwrap().pushed_seq, 6);
    assert!(s.hub_unsent("w", 10).unwrap().is_empty());
    assert_eq!(s.hub_compactable("w", 3).unwrap(), vec!["a", "b"]);
}

#[test]
fn upstream_state_starts_over_for_another_server() {
    let dir = tempfile::tempdir().unwrap();
    let mut s = make(dir.path());
    s.hub_ensure_workspace("w", "").unwrap();
    assert_eq!(s.hub_upstream("w").unwrap().server, None);
    s.hub_set_upstream("w", Some("https://a.test")).unwrap();
    s.hub_set_upstream_cursor("w", 40).unwrap();
    s.hub_set_pushed("w", 9).unwrap();
    s.hub_set_synced("w", 1234).unwrap();
    s.hub_set_scopes("w", "[]").unwrap();
    let file = seal_file(s.dir(), &b"bytes"[..]).unwrap();
    s.hub_add_file("w", "f1", "f.txt", "text/plain", file, true)
        .unwrap();

    // The same server again: nothing changes.
    s.hub_set_upstream("w", Some("https://a.test")).unwrap();
    let up = s.hub_upstream("w").unwrap();
    assert_eq!(
        (up.cursor, up.pushed_seq, up.last_synced_at),
        (40, 9, Some(1234))
    );
    assert!(s.hub_files_to_upload("w").unwrap().is_empty());

    s.hub_set_upstream("w", Some("https://b.test")).unwrap();
    let up = s.hub_upstream("w").unwrap();
    assert_eq!(up.server.as_deref(), Some("https://b.test"));
    assert_eq!((up.cursor, up.pushed_seq, up.last_synced_at), (0, 0, None));
    assert_eq!(up.scopes, None);
    assert_eq!(s.hub_files_to_upload("w").unwrap(), vec!["f1"]);
    s.hub_mark_uploaded("w", "f1").unwrap();
    assert!(s.hub_files_to_upload("w").unwrap().is_empty());
}

#[test]
fn doc_scopes_keep_the_first_one_named() {
    let dir = tempfile::tempdir().unwrap();
    let s = make(dir.path());
    s.hub_set_doc_scope("w", "d", "team").unwrap();
    s.hub_set_doc_scope("w", "d", "private").unwrap();
    assert_eq!(s.hub_doc_scope("w", "d").unwrap().as_deref(), Some("team"));
    assert_eq!(s.hub_doc_scope("w", "e").unwrap(), None);
}

#[test]
fn attachments_are_encrypted_per_workspace_and_replaced_whole() {
    let dir = tempfile::tempdir().unwrap();
    let mut s = make(dir.path());
    let sealed = seal_file(s.dir(), MARKER).unwrap();
    assert!(matches!(
        s.hub_add_file("w", "f", "a", "text/plain", sealed, false),
        Err(Error::NotFound)
    ));
    // Not kept: its bytes are gone from disk.
    assert_eq!(fs::read_dir(dir.path().join("files")).unwrap().count(), 0);

    s.hub_ensure_workspace("w", "").unwrap();
    s.hub_ensure_workspace("v", "").unwrap();
    let mut content = MARKER.to_vec();
    content.extend_from_slice(b" one");
    let sealed = seal_file(s.dir(), content.as_slice()).unwrap();
    let info = s
        .hub_add_file("w", "f", "one.txt", "text/plain", sealed, false)
        .unwrap();
    assert_eq!((info.id.as_str(), info.size), ("f", content.len() as u64));
    assert!(s.hub_file("v", "f").unwrap().is_none());
    let found = s.hub_file("w", "f").unwrap().unwrap();
    assert_eq!(
        (found.info.name.as_str(), found.uploaded),
        ("one.txt", false)
    );
    let mut out = Vec::new();
    s.hub_open_file("w", "f")
        .unwrap()
        .read_to(&mut out)
        .unwrap();
    assert_eq!(out, content);

    // The same id again: the new bytes replace the old, on disk too.
    let sealed = seal_file(s.dir(), &b"two"[..]).unwrap();
    s.hub_add_file("w", "f", "two.txt", "text/plain", sealed, true)
        .unwrap();
    let mut out = Vec::new();
    s.hub_open_file("w", "f")
        .unwrap()
        .read_to(&mut out)
        .unwrap();
    assert_eq!(out, b"two");
    assert!(s.hub_file("w", "f").unwrap().unwrap().uploaded);
    assert_eq!(fs::read_dir(dir.path().join("files")).unwrap().count(), 1);

    s.checkpoint().unwrap();
    for entry in fs::read_dir(dir.path()).unwrap() {
        let path = entry.unwrap().path();
        if path.is_file() {
            let bytes = fs::read(&path).unwrap();
            assert!(!bytes.windows(MARKER.len()).any(|w| w == MARKER));
        }
    }
}
