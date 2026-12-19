//! End to end: two hubs (two computers) sync through a blind server that stores only sealed
//! updates. A member is removed, the scope moves to a new epoch, and the removed device can
//! neither read what comes after nor keep writing.
#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::indexing_slicing,
    clippy::panic,
    clippy::arithmetic_side_effects
)]

use std::{
    collections::{HashMap, HashSet},
    path::Path,
    sync::{Arc, Mutex},
    time::Duration,
};

use axum::{
    Router,
    extract::{Path as UrlPath, State, WebSocketUpgrade},
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    routing::get,
};
use ws_crypto::{DeviceKeys, Keyring, ScopeKey, envelope, lock::LockParams, update::Header};
use ws_hub::{
    E2eIdentity, HubOptions, RunningHub, UpstreamError, UpstreamLink, serve_socket, start,
};
use ws_store::{Store, Unlock};
use ws_sync::{
    Access, Codec, LogStore, MemoryLogStore, Options, SealedCodec, SyncHub,
    blind::{BlindPolicy, Membership},
};
use yrs::{Doc, GetString, ReadTxn, StateVector, Text, Transact, Update, updates::decoder::Decode};

const WS: &str = "w";
const TOKEN: &str = "server-token";
const FROM_A: &str = "E2E-MARKER-written-by-A";
const FROM_B: &str = "E2E-MARKER-reply-from-B";
const AFTER: &str = "E2E-MARKER-after-B-left";

/// A scope's current epoch and its member devices' signing keys.
type Scope = (u32, HashSet<[u8; 32]>);

/// Who may write, per scope.
#[derive(Default)]
struct Members(Mutex<HashMap<String, Scope>>);

impl Members {
    fn set(&self, scope: &str, epoch: u32, devices: &[&DeviceKeys]) {
        let keys = devices.iter().map(|d| d.public().sign).collect();
        self.0.lock().unwrap().insert(scope.into(), (epoch, keys));
    }
}

impl Membership for Members {
    fn may_write(&self, _workspace: &str, _doc: &str, header: &Header) -> bool {
        self.0
            .lock()
            .unwrap()
            .get(&header.scope)
            .is_some_and(|(epoch, keys)| *epoch == header.epoch && keys.contains(&header.author))
    }
}

#[derive(Clone)]
struct Server {
    sync: SyncHub<MemoryLogStore>,
    store: Arc<MemoryLogStore>,
    members: Arc<Members>,
}

async fn socket(
    State(server): State<Server>,
    UrlPath(workspace): UrlPath<String>,
    headers: HeaderMap,
    upgrade: WebSocketUpgrade,
) -> Response {
    let ok = headers
        .get("authorization")
        .is_some_and(|v| v.as_bytes() == format!("Bearer {TOKEN}").as_bytes());
    if !ok {
        return StatusCode::UNAUTHORIZED.into_response();
    }
    upgrade.on_upgrade(move |ws| async move {
        let access = Access {
            user_id: Some("someone".into()),
            policy: Some(Arc::new(BlindPolicy::new(
                workspace.clone(),
                server.members.clone(),
            ))),
            ..Access::default()
        };
        serve_socket(&server.sync, ws, &workspace, access, || {}).await;
    })
}

/// A blind server: SyncHub over sealed updates, on a port of 127.0.0.1.
async fn blind_server() -> (Server, u16) {
    let codec: Arc<dyn Codec> = Arc::new(SealedCodec);
    let store = Arc::new(MemoryLogStore::new(Arc::clone(&codec)));
    let server = Server {
        sync: SyncHub::new(Arc::clone(&store), codec, Options::default()),
        store,
        members: Arc::new(Members::default()),
    };
    let app = Router::new()
        .route("/api/sync/{workspace}", get(socket))
        .with_state(server.clone());
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    tokio::spawn(async move { axum::serve(listener, app).await });
    (server, port)
}

const SECRET: [u8; 32] = [3u8; 32];

async fn hub(dir: &Path) -> RunningHub {
    let mut options = HubOptions::new(dir, "test");
    options.port = 0;
    options.idle = Duration::from_secs(600);
    start(options, |d| {
        Store::create_with(d, &[Unlock::Machine(&SECRET)], 0, LockParams::MIN).map(|(s, _)| s)
    })
    .await
    .unwrap()
}

fn identity(device: &DeviceKeys, keys: &[&ScopeKey]) -> E2eIdentity {
    let mut ring = Keyring::new();
    for k in keys {
        ring.insert((*k).clone());
    }
    E2eIdentity {
        device: device.clone(),
        keys: ring,
        default_scope: "team".into(),
    }
}

fn link(port: u16, device: &str) -> UpstreamLink {
    UpstreamLink {
        server: format!("http://127.0.0.1:{port}"),
        token: TOKEN.into(),
        device_id: device.into(),
    }
}

fn edit(client: u64, text: &str) -> Vec<u8> {
    let doc = Doc::with_client_id(client);
    let t = doc.get_or_insert_text("t");
    t.insert(&mut doc.transact_mut(), 0, text);
    doc.transact()
        .encode_state_as_update_v1(&StateVector::default())
}

fn text_of(hub: &RunningHub, doc: &str) -> Option<String> {
    let state = hub.log().doc_state(WS, doc).unwrap()?;
    let d = Doc::new();
    let t = d.get_or_insert_text("t");
    d.transact_mut()
        .apply_update(Update::decode_v1(&state).unwrap())
        .unwrap();
    Some(t.get_string(&d.transact()))
}

/// An app on this computer writes `text` to `doc`.
async fn write(hub: &RunningHub, client: u64, doc: &str, text: &str) {
    hub.log()
        .lock()
        .unwrap()
        .hub_ensure_workspace(WS, "")
        .unwrap();
    hub.sync()
        .append_as(WS, vec![(doc.into(), edit(client, text))], "app", None)
        .await
        .unwrap();
}

fn server_holds_no_plaintext(server: &Server) {
    let rows = server.store.rows(WS).unwrap();
    assert!(!rows.is_empty());
    for row in rows {
        for marker in [FROM_A, FROM_B, AFTER] {
            assert!(
                !row.data
                    .windows(marker.len())
                    .any(|w| w == marker.as_bytes()),
                "the server can read {}",
                row.doc_id
            );
        }
    }
}

#[tokio::test]
async fn two_hubs_sync_through_a_blind_server_and_a_removed_member_is_locked_out() {
    let (server, port) = blind_server().await;
    let a_dir = tempfile::tempdir().unwrap();
    let b_dir = tempfile::tempdir().unwrap();
    let (a, b) = (hub(a_dir.path()).await, hub(b_dir.path()).await);

    // A makes the scope's key and hands it to B's device in an envelope (via the server).
    let a_dev = DeviceKeys::generate().unwrap();
    let b_dev = DeviceKeys::generate().unwrap();
    let k1 = ScopeKey::generate("team", 1).unwrap();
    let for_b = envelope::seal(&a_dev, &b_dev.public(), &k1).unwrap();
    let k1_at_b = envelope::open(&b_dev, &for_b).unwrap().key;
    server.members.set("team", 1, &[&a_dev, &b_dev]);
    let a_id = identity(&a_dev, &[&k1]);
    let b_id = identity(&b_dev, &[&k1_at_b]);
    let (a_link, b_link) = (link(port, "a"), link(port, "b"));

    // A writes and syncs; the server stores only sealed bytes.
    write(&a, 1, "page", FROM_A).await;
    let s = a.sync_upstream(WS, &a_link, &a_id).await.unwrap();
    assert_eq!((s.pushed, s.refused, s.unreadable), (1, 0, 0));
    server_holds_no_plaintext(&server);

    // B gets it, readable.
    let s = b.sync_upstream(WS, &b_link, &b_id).await.unwrap();
    assert_eq!((s.received, s.unreadable), (1, 0));
    assert_eq!(text_of(&b, "page").as_deref(), Some(FROM_A));

    // B replies; A gets the reply. Nothing B received is sent back up.
    write(&b, 2, "reply", FROM_B).await;
    let s = b.sync_upstream(WS, &b_link, &b_id).await.unwrap();
    assert_eq!((s.pushed, s.refused), (1, 0));
    let s = a.sync_upstream(WS, &a_link, &a_id).await.unwrap();
    assert_eq!((s.pushed, s.unreadable), (0, 0));
    assert_eq!(text_of(&a, "reply").as_deref(), Some(FROM_B));
    assert_eq!(server.store.rows(WS).unwrap().len(), 2);
    server_holds_no_plaintext(&server);

    // B is removed: a new epoch, its key sealed to A's devices only.
    let k2 = k1.rotate().unwrap();
    server.members.set("team", 2, &[&a_dev]);
    let a_id = identity(&a_dev, &[&k1, &k2]);
    write(&a, 1, "after", AFTER).await;
    let s = a.sync_upstream(WS, &a_link, &a_id).await.unwrap();
    assert_eq!((s.pushed, s.refused), (1, 0));

    // B still receives the bytes, but can't open them. (What it does receive readable is
    // its own reply, from before its cursor moved past it.)
    let s = b.sync_upstream(WS, &b_link, &b_id).await.unwrap();
    assert_eq!(s.unreadable, 1);
    assert_eq!(text_of(&b, "after"), None);
    // What B had stays B's (written down in the threat model).
    assert_eq!(text_of(&b, "page").as_deref(), Some(FROM_A));

    // And B can't keep writing with the old epoch's key.
    write(&b, 2, "late", "late").await;
    let s = b.sync_upstream(WS, &b_link, &b_id).await.unwrap();
    assert_eq!((s.pushed, s.refused), (0, 1));
    assert!(
        server
            .store
            .rows(WS)
            .unwrap()
            .iter()
            .all(|r| r.doc_id != "late")
    );
    // Refused rows aren't retried.
    let s = b.sync_upstream(WS, &b_link, &b_id).await.unwrap();
    assert_eq!((s.pushed, s.refused), (0, 0));

    // A device that was never a member can't write either, even with a key it made up.
    let c_dev = DeviceKeys::generate().unwrap();
    let c_id = identity(&c_dev, &[&ScopeKey::generate("team", 2).unwrap()]);
    let c_dir = tempfile::tempdir().unwrap();
    let c = hub(c_dir.path()).await;
    write(&c, 3, "page", "vandalism").await;
    let s = c.sync_upstream(WS, &link(port, "c"), &c_id).await.unwrap();
    assert_eq!((s.pushed, s.refused), (0, 1));
    // ...nor read: everything it received was unreadable.
    assert_eq!(s.received, 0);
    assert!(s.unreadable >= 3);

    server_holds_no_plaintext(&server);
    for h in [a, b, c] {
        h.close().await;
    }
}

#[tokio::test]
async fn the_token_only_goes_to_this_computer_and_must_be_right() {
    let (_server, port) = blind_server().await;
    let dir = tempfile::tempdir().unwrap();
    let hub = hub(dir.path()).await;
    let dev = DeviceKeys::generate().unwrap();
    let id = identity(&dev, &[&ScopeKey::generate("team", 1).unwrap()]);
    for server in [
        "http://example.com",
        "https://example.com",
        "http://10.0.0.1:80",
    ] {
        let l = UpstreamLink {
            server: server.into(),
            token: TOKEN.into(),
            device_id: "d".into(),
        };
        assert!(
            matches!(
                hub.sync_upstream(WS, &l, &id).await,
                Err(UpstreamError::Insecure(_))
            ),
            "{server}"
        );
    }
    let wrong = UpstreamLink {
        token: "nope".into(),
        ..link(port, "d")
    };
    assert!(matches!(
        hub.sync_upstream(WS, &wrong, &id).await,
        Err(UpstreamError::Connect(_))
    ));
    // No key for the doc's scope: nothing is sent in the clear instead.
    write(&hub, 1, "d", "x").await;
    let other = E2eIdentity {
        default_scope: "elsewhere".into(),
        ..identity(&dev, &[])
    };
    assert!(matches!(
        hub.sync_upstream(WS, &link(port, "d"), &other).await,
        Err(UpstreamError::NoKey(s)) if s == "elsewhere"
    ));
    hub.close().await;
}

#[tokio::test]
async fn a_member_cannot_smuggle_bad_yjs_past_the_hub() {
    let (server, port) = blind_server().await;
    let dir = tempfile::tempdir().unwrap();
    let hub = hub(dir.path()).await;
    let (a_dev, b_dev) = (
        DeviceKeys::generate().unwrap(),
        DeviceKeys::generate().unwrap(),
    );
    let k1 = ScopeKey::generate("team", 1).unwrap();
    server.members.set("team", 1, &[&a_dev, &b_dev]);

    // A (a member, so it has the key and a valid signature) seals bytes that aren't a valid
    // Yjs update: 25 bytes that make yrs allocate ~260 MB, and plain junk.
    let bomb = [
        1u8, 1, 0x80, 0x80, 0x80, 0x80, 0x0f, 0, 0x28, 0, 0x80, 0x80, 0x80, 0x80, 0x0f, 1, 0x61, 0,
        0, 0, 0, 0, 0, 0, 0,
    ];
    for (doc, bytes) in [("page", &bomb[..]), ("other", &b"junk"[..])] {
        let sealed = ws_crypto::update::seal(&a_dev, &k1, WS, doc, bytes).unwrap();
        server
            .sync
            .append_as(WS, vec![(doc.into(), sealed)], "a", None)
            .await
            .unwrap();
    }
    let s = hub
        .sync_upstream(WS, &link(port, "b"), &identity(&b_dev, &[&k1]))
        .await
        .unwrap();
    assert_eq!((s.received, s.unreadable), (0, 2));
    assert_eq!(text_of(&hub, "page"), None);
    hub.close().await;
}
