//! The hub's behaviour, after main's `packages/sync/src/hub.test.ts`.
#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::indexing_slicing,
    clippy::panic,
    clippy::arithmetic_side_effects
)]

use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use ws_proto::{
    AccessScope, ClientMessage, PROTOCOL_VERSION, PushItem, ScopeKind, ScopeRole, ServerMessage,
    SyncMode, close_code, decode_server, encode_client,
};
use ws_sync::{
    Access, AccessChange, Codec, Connection, DocPolicy, LogStore, MemoryLogStore, NewRow, Options,
    Peer, SealedCodec, SyncHub, YjsCodec,
};
use yrs::{Doc, GetString, ReadTxn, StateVector, Text, Transact, Update, updates::decoder::Decode};

const WS: &str = "ws";

fn edit(text: &str) -> Vec<u8> {
    let doc = Doc::new();
    let t = doc.get_or_insert_text("t");
    t.insert(&mut doc.transact_mut(), 0, text);
    doc.transact()
        .encode_state_as_update_v1(&StateVector::default())
}

fn contents(updates: &[&[u8]]) -> String {
    let doc = Doc::new();
    let t = doc.get_or_insert_text("t");
    {
        let mut txn = doc.transact_mut();
        for u in updates {
            txn.apply_update(Update::decode_v1(u).unwrap()).unwrap();
        }
    }
    t.get_string(&doc.transact())
}

#[derive(Default)]
struct TestPeer {
    received: Mutex<Vec<ServerMessage>>,
    buffered: AtomicUsize,
    closed: Mutex<Option<(u16, String)>>,
}

impl Peer for TestPeer {
    fn send(&self, data: Vec<u8>) {
        self.received
            .lock()
            .unwrap()
            .push(decode_server(&data).unwrap());
    }
    fn buffered(&self) -> usize {
        self.buffered.load(Ordering::Relaxed)
    }
    fn close(&self, code: u16, reason: &str) {
        *self.closed.lock().unwrap() = Some((code, reason.to_owned()));
    }
}

struct Client {
    peer: Arc<TestPeer>,
    conn: Connection,
}

impl Client {
    async fn send(&self, message: ClientMessage) {
        self.conn.receive(encode_client(&message)).await;
    }
    async fn hello(&self, cursor: u64, device: &str, mode: SyncMode) {
        self.send(ClientMessage::Hello {
            protocol: PROTOCOL_VERSION,
            mode,
            cursor,
            device_id: device.into(),
            known: vec![],
        })
        .await;
    }
    async fn push(&self, items: &[(u64, &str, Vec<u8>)]) {
        self.send(ClientMessage::Push {
            items: items
                .iter()
                .map(|(local_id, doc, update)| PushItem {
                    local_id: *local_id,
                    doc_id: (*doc).into(),
                    update: update.clone(),
                    scope: None,
                })
                .collect(),
        })
        .await;
    }
    fn received(&self) -> Vec<ServerMessage> {
        self.peer.received.lock().unwrap().clone()
    }
    fn closed(&self) -> Option<(u16, String)> {
        self.peer.closed.lock().unwrap().clone()
    }
    async fn until(&self, what: &str, f: impl Fn(&[ServerMessage]) -> bool) {
        for _ in 0..500 {
            if f(&self.received()) {
                return;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        panic!("timed out waiting for {what}: {:#?}", self.received());
    }
    async fn until_closed(&self) -> (u16, String) {
        for _ in 0..500 {
            if let Some(c) = self.closed() {
                return c;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        panic!("not closed: {:#?}", self.received());
    }
}

struct Setup<C: Codec + Default> {
    store: Arc<MemoryLogStore>,
    hub: SyncHub<MemoryLogStore>,
    _codec: std::marker::PhantomData<C>,
}

impl<C: Codec + Default> Setup<C> {
    fn new(options: Options) -> Self {
        let codec: Arc<dyn Codec> = Arc::new(C::default());
        let store = Arc::new(MemoryLogStore::new(Arc::clone(&codec)));
        let hub = SyncHub::new(Arc::clone(&store), codec, options);
        Setup {
            store,
            hub,
            _codec: std::marker::PhantomData,
        }
    }
    fn open(&self, access: Access) -> Client {
        let peer = Arc::new(TestPeer::default());
        let conn = self
            .hub
            .connect(WS, Arc::clone(&peer) as Arc<dyn Peer>, access);
        Client { peer, conn }
    }
}

fn yjs() -> Setup<YjsCodec> {
    Setup::new(Options::default())
}

/// Each `updates` message as (cursor, [(doc, update)]).
type Batches = Vec<(u64, Vec<(String, Vec<u8>)>)>;

fn updates_of(list: &[ServerMessage]) -> Batches {
    list.iter()
        .filter_map(|m| match m {
            ServerMessage::Updates { cursor, items } => Some((
                *cursor,
                items
                    .iter()
                    .map(|i| (i.doc_id.clone(), i.update.clone()))
                    .collect(),
            )),
            _ => None,
        })
        .collect()
}

fn has_caught_up(list: &[ServerMessage]) -> Option<u64> {
    list.iter().find_map(|m| match m {
        ServerMessage::CaughtUp { cursor } => Some(*cursor),
        _ => None,
    })
}

#[tokio::test]
async fn needs_a_hello_first_and_the_same_protocol_version() {
    let s = yjs();
    let a = s.open(Access::default());
    a.send(ClientMessage::Open { doc_id: "x".into() }).await;
    assert_eq!(a.until_closed().await.0, close_code::PROTOCOL);
    assert!(matches!(&a.received()[0], ServerMessage::Error { code, .. } if code == "protocol"));

    let b = s.open(Access::default());
    b.send(ClientMessage::Hello {
        protocol: 99,
        mode: SyncMode::Replica,
        cursor: 0,
        device_id: "d".into(),
        known: vec![],
    })
    .await;
    assert_eq!(
        b.until_closed().await,
        (close_code::PROTOCOL, "Protocol version".into())
    );

    let c = s.open(Access::default());
    c.conn.receive(vec![200, 1]).await;
    assert_eq!(c.until_closed().await.0, close_code::PROTOCOL);

    let d = s.open(Access::default());
    d.hello(0, "d", SyncMode::Replica).await;
    d.hello(0, "d", SyncMode::Replica).await;
    assert_eq!(
        d.until_closed().await,
        (close_code::PROTOCOL, "Hello twice".into())
    );
}

#[tokio::test]
async fn catches_up_in_batches_merged_per_doc_and_acknowledges_pushes() {
    let s = yjs();
    let a = s.open(Access::default());
    a.hello(0, "a", SyncMode::Replica).await;
    a.push(&[
        (1, "d1", edit("one")),
        (2, "d2", edit("two")),
        (3, "d1", edit("three")),
    ])
    .await;
    a.until("ack", |m| {
        m.iter().any(|m| matches!(m, ServerMessage::Ack { .. }))
    })
    .await;
    let ack = a
        .received()
        .into_iter()
        .find_map(|m| match m {
            ServerMessage::Ack { items } => Some(items),
            _ => None,
        })
        .unwrap();
    assert_eq!(
        ack.iter()
            .map(|i| (i.local_id, i.seq, i.denied))
            .collect::<Vec<_>>(),
        vec![(1, 1, false), (2, 2, false), (3, 3, false)]
    );

    let b = s.open(Access::default());
    b.hello(0, "b", SyncMode::Replica).await;
    b.until("caught-up", |m| has_caught_up(m).is_some()).await;
    assert_eq!(has_caught_up(&b.received()), Some(3));
    let batches = updates_of(&b.received());
    assert_eq!(batches.len(), 1);
    let (cursor, items) = &batches[0];
    assert_eq!(*cursor, 3);
    assert_eq!(items.len(), 2, "one merged update per doc");
    let d1 = &items.iter().find(|(d, _)| d == "d1").unwrap().1;
    let text = contents(&[d1]);
    assert!(text.contains("one") && text.contains("three"));

    // The pusher gets the cursor moves but not its own rows back.
    a.until("a caught up", |m| has_caught_up(m).is_some()).await;
    assert!(
        updates_of(&a.received())
            .iter()
            .all(|(_, items)| items.is_empty())
    );
}

#[tokio::test]
async fn splits_large_catch_ups_by_size() {
    let s: Setup<YjsCodec> = Setup::new(Options {
        batch_bytes: 64,
        ..Options::default()
    });
    let a = s.open(Access::default());
    a.hello(0, "a", SyncMode::Replica).await;
    let items: Vec<(u64, &str, Vec<u8>)> =
        (1..=6).map(|i| (i, "d", edit(&"x".repeat(50)))).collect();
    a.push(&items).await;
    a.until("ack", |m| {
        m.iter().any(|m| matches!(m, ServerMessage::Ack { .. }))
    })
    .await;
    let b = s.open(Access::default());
    b.hello(0, "b", SyncMode::Replica).await;
    b.until("caught-up", |m| has_caught_up(m).is_some()).await;
    let batches = updates_of(&b.received());
    assert!(batches.len() >= 3, "{} batches", batches.len());
    let cursors: Vec<u64> = batches.iter().map(|(c, _)| *c).collect();
    assert!(cursors.windows(2).all(|w| w[0] < w[1]));
    assert_eq!(*cursors.last().unwrap(), 6);
}

#[tokio::test]
async fn broadcasts_pushes_live_to_the_other_connections() {
    let s = yjs();
    let a = s.open(Access::default());
    let b = s.open(Access::default());
    a.hello(0, "a", SyncMode::Replica).await;
    b.hello(0, "b", SyncMode::Replica).await;
    b.until("b caught up", |m| has_caught_up(m).is_some()).await;
    a.push(&[(1, "d", edit("live"))]).await;
    b.until("live update", |m| {
        updates_of(m).iter().any(|(_, items)| !items.is_empty())
    })
    .await;
    let got = updates_of(&b.received());
    let (_, items) = got.iter().find(|(_, i)| !i.is_empty()).unwrap();
    assert_eq!(contents(&[&items[0].1]), "live");
}

#[tokio::test]
async fn sends_rows_appended_outside_the_hub_after_a_notify() {
    let s = yjs();
    let a = s.open(Access::default());
    a.hello(0, "a", SyncMode::Replica).await;
    a.until("caught up", |m| has_caught_up(m).is_some()).await;
    s.store
        .append(
            WS,
            &[NewRow {
                doc_id: "d".into(),
                data: edit("elsewhere"),
                device_id: Some("other".into()),
                user_id: None,
            }],
        )
        .unwrap();
    s.hub.notify(WS);
    a.until("the outside row", |m| {
        updates_of(m).iter().any(|(_, items)| !items.is_empty())
    })
    .await;
}

#[tokio::test]
async fn opens_docs_for_partial_clients_only() {
    let s = yjs();
    let w = s.open(Access::default());
    w.hello(0, "w", SyncMode::Replica).await;
    w.push(&[(1, "open-me", edit("hello")), (2, "other", edit("nope"))])
        .await;
    w.until("ack", |m| {
        m.iter().any(|m| matches!(m, ServerMessage::Ack { .. }))
    })
    .await;

    let p = s.open(Access::default());
    p.hello(0, "p", SyncMode::Partial).await;
    p.until("caught up", |m| has_caught_up(m).is_some()).await;
    // Partial clients start at the end of the log.
    assert_eq!(has_caught_up(&p.received()), Some(2));
    p.send(ClientMessage::Open {
        doc_id: "open-me".into(),
    })
    .await;
    p.until("state", |m| {
        m.iter().any(|m| matches!(m, ServerMessage::State { .. }))
    })
    .await;
    let state = p
        .received()
        .into_iter()
        .find_map(|m| match m {
            ServerMessage::State { doc_id, update } if doc_id == "open-me" => Some(update),
            _ => None,
        })
        .unwrap();
    assert_eq!(contents(&[&state]), "hello");

    // Live rows reach it for open docs only.
    w.push(&[(3, "other", edit("x")), (4, "open-me", edit("y"))])
        .await;
    p.until("live row", |m| {
        updates_of(m).iter().any(|(_, items)| !items.is_empty())
    })
    .await;
    let docs: Vec<String> = updates_of(&p.received())
        .into_iter()
        .flat_map(|(_, items)| items.into_iter().map(|(d, _)| d))
        .collect();
    assert_eq!(docs, vec!["open-me".to_string()]);

    // A replica can't open.
    w.send(ClientMessage::Open { doc_id: "x".into() }).await;
    assert_eq!(
        w.until_closed().await,
        (
            close_code::PROTOCOL,
            "Only partial clients open docs".into()
        )
    );
}

#[tokio::test]
async fn refuses_malformed_updates() {
    let s = yjs();
    let a = s.open(Access::default());
    a.hello(0, "a", SyncMode::Replica).await;
    a.push(&[(1, "d", vec![0xc3, 0xc6, 0xdd, 0x68, 0x44, 0x5e])])
        .await;
    assert_eq!(
        a.until_closed().await,
        (close_code::PROTOCOL, "Malformed update for d".into())
    );
    assert!(s.store.rows(WS).unwrap().is_empty());
}

struct Rules {
    readable: Vec<&'static str>,
    writable: Vec<&'static str>,
    placed: Mutex<Vec<String>>,
}

impl DocPolicy for Rules {
    fn can_read(&self, doc: &str) -> bool {
        self.readable.contains(&doc)
    }
    fn can_write(&self, doc: &str, _scope: Option<&str>) -> bool {
        // A row may go in only once its page is placed (in this push or before).
        if doc == "row" {
            return self.placed.lock().unwrap().iter().any(|d| d == "page");
        }
        let ok = self.writable.contains(&doc);
        if ok {
            self.placed.lock().unwrap().push(doc.to_owned());
        }
        ok
    }
}

fn rules(readable: &[&'static str], writable: &[&'static str]) -> Arc<Rules> {
    Arc::new(Rules {
        readable: readable.to_vec(),
        writable: writable.to_vec(),
        placed: Mutex::new(vec![]),
    })
}

#[tokio::test]
async fn stores_only_what_the_policy_allows_and_sends_its_copy_of_the_rest() {
    let s = yjs();
    let owner = s.open(Access::default());
    owner.hello(0, "o", SyncMode::Replica).await;
    owner.push(&[(1, "ro", edit("original"))]).await;
    owner
        .until("ack", |m| {
            m.iter().any(|m| matches!(m, ServerMessage::Ack { .. }))
        })
        .await;

    let policy = rules(&["ro", "rw"], &["rw"]);
    let a = s.open(Access {
        policy: Some(policy),
        ..Access::default()
    });
    a.hello(0, "a", SyncMode::Replica).await;
    a.until("caught up", |m| has_caught_up(m).is_some()).await;
    a.push(&[
        (10, "rw", edit("ok")),
        (11, "ro", edit("no")),
        (12, "secret", edit("no")),
    ])
    .await;
    a.until("revoke", |m| {
        m.iter().any(|m| matches!(m, ServerMessage::Revoke { .. }))
    })
    .await;
    let received = a.received();
    let ack = received
        .iter()
        .find_map(|m| match m {
            ServerMessage::Ack { items } => Some(items.clone()),
            _ => None,
        })
        .unwrap();
    assert_eq!(
        ack.iter()
            .map(|i| (i.local_id, i.denied))
            .collect::<Vec<_>>(),
        vec![(10, false), (11, true), (12, true)]
    );
    assert!(ack[1].seq == 0 && ack[2].seq == 0);
    let state = received
        .iter()
        .find_map(|m| match m {
            ServerMessage::State { doc_id, update } if doc_id == "ro" => Some(update.clone()),
            _ => None,
        })
        .unwrap();
    assert_eq!(contents(&[&state]), "original");
    assert!(received.iter().any(
        |m| matches!(m, ServerMessage::Revoke { doc_ids, .. } if doc_ids == &["secret".to_string()])
    ));
    let docs: Vec<String> = s
        .store
        .rows(WS)
        .unwrap()
        .into_iter()
        .map(|r| r.doc_id)
        .collect();
    assert_eq!(docs, vec!["ro", "rw"]);
}

#[tokio::test]
async fn asks_a_refused_doc_again_after_the_rest_of_the_push() {
    let s = yjs();
    let a = s.open(Access {
        policy: Some(rules(&["page", "row"], &["page"])),
        ..Access::default()
    });
    a.hello(0, "a", SyncMode::Replica).await;
    a.push(&[
        (1, "row", edit("r1")),
        (2, "page", edit("p")),
        (3, "row", edit("r2")),
    ])
    .await;
    a.until("ack", |m| {
        m.iter().any(|m| matches!(m, ServerMessage::Ack { .. }))
    })
    .await;
    let ack = a
        .received()
        .into_iter()
        .find_map(|m| match m {
            ServerMessage::Ack { items } => Some(items),
            _ => None,
        })
        .unwrap();
    assert!(ack.iter().all(|i| !i.denied));
    // The row's two updates stay in order.
    let rows: Vec<(String, u64)> = s
        .store
        .rows(WS)
        .unwrap()
        .into_iter()
        .map(|r| (r.doc_id, r.seq))
        .collect();
    assert_eq!(
        rows,
        vec![("row".into(), 1), ("page".into(), 2), ("row".into(), 3)]
    );
}

fn scope(id: &str) -> AccessScope {
    AccessScope {
        id: id.into(),
        kind: ScopeKind::Teamspace,
        name: id.into(),
        tree_doc: format!("{id}-tree"),
        parent: String::new(),
        role: ScopeRole::Edit,
        flags: 0,
    }
}

#[tokio::test]
async fn sends_only_readable_docs_refuses_opening_the_rest_and_starts_with_scopes() {
    let s = yjs();
    let w = s.open(Access::default());
    w.hello(0, "w", SyncMode::Replica).await;
    w.push(&[(1, "mine", edit("a")), (2, "theirs", edit("b"))])
        .await;
    w.until("ack", |m| {
        m.iter().any(|m| matches!(m, ServerMessage::Ack { .. }))
    })
    .await;

    let r = s.open(Access {
        policy: Some(rules(&["mine"], &[])),
        scopes: Some(vec![scope("eng")]),
        ..Access::default()
    });
    r.hello(0, "r", SyncMode::Replica).await;
    r.until("caught up", |m| has_caught_up(m).is_some()).await;
    let received = r.received();
    assert!(matches!(&received[0], ServerMessage::Access { scopes } if scopes == &[scope("eng")]));
    let docs: Vec<String> = updates_of(&received)
        .into_iter()
        .flat_map(|(_, items)| items.into_iter().map(|(d, _)| d))
        .collect();
    assert_eq!(docs, vec!["mine".to_string()]);

    let p = s.open(Access {
        policy: Some(rules(&["mine"], &[])),
        ..Access::default()
    });
    p.hello(0, "p", SyncMode::Partial).await;
    p.send(ClientMessage::Open {
        doc_id: "theirs".into(),
    })
    .await;
    p.until("refused", |m| {
        m.iter()
            .any(|m| matches!(m, ServerMessage::Refused { doc_id } if doc_id == "theirs"))
    })
    .await;
}

#[tokio::test]
async fn reauthorizes_revoking_what_was_lost_and_backfilling_what_was_gained() {
    let s = yjs();
    let w = s.open(Access::default());
    w.hello(0, "w", SyncMode::Replica).await;
    w.push(&[(1, "a", edit("A")), (2, "b", edit("B"))]).await;
    w.until("ack", |m| {
        m.iter().any(|m| matches!(m, ServerMessage::Ack { .. }))
    })
    .await;

    let r = s.open(Access {
        policy: Some(rules(&["a"], &[])),
        ..Access::default()
    });
    r.hello(0, "r", SyncMode::Replica).await;
    r.until("caught up", |m| has_caught_up(m).is_some()).await;
    r.conn.reauthorize(AccessChange {
        policy: rules(&["b"], &[]),
        scopes: vec![scope("new")],
        gained: vec!["b".into()],
        lost: vec!["a".into()],
        lost_scopes: vec!["old".into()],
        reconcile: None,
    });
    r.until("access", |m| {
        m.iter()
            .filter(|m| matches!(m, ServerMessage::Access { .. }))
            .count()
            == 1
    })
    .await;
    let received = r.received();
    let revoke = received
        .iter()
        .position(|m| matches!(m, ServerMessage::Revoke { doc_ids, scopes } if doc_ids == &["a".to_string()] && scopes == &["old".to_string()]))
        .unwrap();
    let backfill = received
        .iter()
        .position(|m| matches!(m, ServerMessage::Backfill { items } if items.len() == 1 && items[0].doc_id == "b" && contents(&[&items[0].update]) == "B"))
        .unwrap();
    let access = received
        .iter()
        .position(|m| matches!(m, ServerMessage::Access { .. }))
        .unwrap();
    assert!(revoke < backfill && backfill < access);

    // From now on, the new policy filters the live rows.
    w.push(&[(3, "a", edit("A2")), (4, "b", edit("B2"))]).await;
    r.until("live b", |m| {
        updates_of(m)
            .iter()
            .any(|(_, items)| items.iter().any(|(d, _)| d == "b"))
    })
    .await;
    assert!(
        updates_of(&r.received())
            .iter()
            .all(|(c, items)| *c < 3 || items.iter().all(|(d, _)| d != "a"))
    );
}

#[tokio::test]
async fn starts_over_when_the_client_is_ahead_of_the_log() {
    let s = yjs();
    let w = s.open(Access::default());
    w.hello(0, "w", SyncMode::Replica).await;
    w.push(&[(1, "d", edit("x"))]).await;
    w.until("ack", |m| {
        m.iter().any(|m| matches!(m, ServerMessage::Ack { .. }))
    })
    .await;
    let r = s.open(Access::default());
    r.hello(50, "r", SyncMode::Replica).await;
    r.until("caught up", |m| has_caught_up(m).is_some()).await;
    assert_eq!(has_caught_up(&r.received()), Some(1));
    assert_eq!(updates_of(&r.received())[0].1.len(), 1);
}

#[tokio::test]
async fn waits_for_slow_sockets_and_closes_them_if_they_stay_stuck() {
    let s: Setup<YjsCodec> = Setup::new(Options {
        max_buffered: 10,
        slow_timeout: Duration::from_millis(200),
        ..Options::default()
    });
    let w = s.open(Access::default());
    w.hello(0, "w", SyncMode::Replica).await;
    w.push(&[(1, "d", edit("x"))]).await;
    w.until("ack", |m| {
        m.iter().any(|m| matches!(m, ServerMessage::Ack { .. }))
    })
    .await;

    // Full for a while, then drained: it catches up.
    let r = s.open(Access::default());
    r.peer.buffered.store(1000, Ordering::Relaxed);
    r.hello(0, "r", SyncMode::Replica).await;
    tokio::time::sleep(Duration::from_millis(80)).await;
    assert!(updates_of(&r.received()).is_empty());
    r.peer.buffered.store(0, Ordering::Relaxed);
    r.until("caught up", |m| has_caught_up(m).is_some()).await;

    // Full for good: closed as too slow.
    let stuck = s.open(Access::default());
    stuck.peer.buffered.store(1000, Ordering::Relaxed);
    stuck.hello(0, "s", SyncMode::Replica).await;
    assert_eq!(
        stuck.until_closed().await,
        (close_code::SLOW, "Too slow".into())
    );
}

#[tokio::test]
async fn closes_everything_on_shutdown_and_forgets_closed_connections() {
    let s = yjs();
    let a = s.open(Access::default());
    let b = s.open(Access::default());
    a.hello(0, "a", SyncMode::Replica).await;
    b.hello(0, "b", SyncMode::Signal).await;
    b.until("caught up", |m| has_caught_up(m).is_some()).await;
    assert_eq!(s.hub.connection_count(), 2);
    s.hub
        .close_all(close_code::GOING_AWAY, "Server shutting down");
    assert_eq!(a.until_closed().await.0, close_code::GOING_AWAY);
    assert_eq!(b.until_closed().await.0, close_code::GOING_AWAY);
    for _ in 0..100 {
        if s.hub.connection_count() == 0 {
            break;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    assert_eq!(s.hub.connection_count(), 0);
}

#[tokio::test]
async fn signal_connections_get_no_updates_and_may_not_push() {
    let s = yjs();
    let w = s.open(Access::default());
    w.hello(0, "w", SyncMode::Replica).await;
    w.push(&[(1, "d", edit("x"))]).await;
    w.until("ack", |m| {
        m.iter().any(|m| matches!(m, ServerMessage::Ack { .. }))
    })
    .await;
    let sig = s.open(Access {
        user_id: Some("u".into()),
        ..Access::default()
    });
    sig.hello(0, "s", SyncMode::Signal).await;
    sig.until("caught up", |m| has_caught_up(m).is_some()).await;
    assert_eq!(has_caught_up(&sig.received()), Some(1));
    s.hub.deliver(WS, "u", "{\"hi\":1}");
    sig.until("notify", |m| {
        m.iter().any(|m| matches!(m, ServerMessage::Notify { .. }))
    })
    .await;
    w.push(&[(2, "d", edit("y"))]).await;
    tokio::time::sleep(Duration::from_millis(50)).await;
    assert!(updates_of(&sig.received()).is_empty());
    sig.push(&[(1, "d", edit("z"))]).await;
    assert_eq!(
        sig.until_closed().await,
        (close_code::PROTOCOL, "Signal connections don’t push".into())
    );
}

#[tokio::test]
async fn host_appends_reach_connections_in_order() {
    let s = yjs();
    s.hub
        .append_as(WS, vec![("d".into(), edit("before"))], "server", None)
        .await
        .unwrap();
    let a = s.open(Access::default());
    a.hello(0, "a", SyncMode::Replica).await;
    a.until("caught up", |m| has_caught_up(m).is_some()).await;
    s.hub
        .append_as(WS, vec![("d".into(), edit("after"))], "server", None)
        .await
        .unwrap();
    a.until("live", |m| updates_of(m).len() >= 2).await;
    let cursors: Vec<u64> = updates_of(&a.received()).iter().map(|(c, _)| *c).collect();
    assert_eq!(cursors, vec![1, 2]);
}

#[tokio::test]
async fn a_blind_hub_stores_sealed_updates_and_bundles_them() {
    use ws_crypto::{DeviceKeys, Keyring, ScopeKey, update};
    let s: Setup<SealedCodec> = Setup::new(Options::default());
    let ada = DeviceKeys::generate().unwrap();
    let key = ScopeKey::generate("eng", 0).unwrap();
    let mut ring = Keyring::new();
    ring.insert(key.clone());
    let one = update::seal(&ada, &key, WS, "d", &edit("one")).unwrap();
    let two = update::seal(&ada, &key, WS, "d", &edit("two")).unwrap();

    let a = s.open(Access::default());
    a.hello(0, "a", SyncMode::Replica).await;
    a.push(&[(1, "d", one), (2, "d", two)]).await;
    a.until("ack", |m| {
        m.iter().any(|m| matches!(m, ServerMessage::Ack { .. }))
    })
    .await;
    // Plain Yjs is refused by a blind hub.
    a.push(&[(3, "d", edit("plain"))]).await;
    assert_eq!(a.until_closed().await.0, close_code::PROTOCOL);

    let b = s.open(Access::default());
    b.hello(0, "b", SyncMode::Replica).await;
    b.until("caught up", |m| has_caught_up(m).is_some()).await;
    let (_, items) = updates_of(&b.received()).remove(0);
    let opened: Vec<Vec<u8>> = update::unbundle(&items[0].1)
        .unwrap()
        .into_iter()
        .map(|u| update::open(&ring, WS, "d", u).unwrap().update)
        .collect();
    let refs: Vec<&[u8]> = opened.iter().map(Vec::as_slice).collect();
    let text = contents(&refs);
    assert!(text.contains("one") && text.contains("two"));
}
