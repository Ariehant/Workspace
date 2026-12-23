//! The hub daemon end to end: real sockets on 127.0.0.1, the encrypted store on disk.
#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::indexing_slicing,
    clippy::panic,
    clippy::arithmetic_side_effects
)]

use std::{
    collections::HashMap,
    fs,
    path::{Path, PathBuf},
    time::Duration,
};

use futures_util::{SinkExt, StreamExt};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio_tungstenite::tungstenite::{self, Message, client::IntoClientRequest};
use ws_crypto::lock::LockParams;
use ws_hub::{
    HubError, HubFile, HubOptions, RunningHub, hub_file_path, lock_path, start, store_dir,
};
use ws_proto::{
    ClientMessage, PROTOCOL_VERSION, PushItem, ServerMessage, SyncMode, close_code, decode_server,
    encode_client,
};
use ws_store::{Store, Unlock};
use yrs::{Doc, GetString, ReadTxn, StateVector, Text, Transact, Update, updates::decoder::Decode};

const SECRET: [u8; 32] = [9u8; 32];
const MARKER: &str = "HUB-DAEMON-PLAINTEXT-4e1d";

fn open(dir: &Path) -> Result<Store, ws_store::Error> {
    if Store::key_path(dir).exists() {
        Store::unlock(dir, &Unlock::Machine(&SECRET))
    } else {
        Store::create_with(dir, &[Unlock::Machine(&SECRET)], 0, LockParams::MIN).map(|(s, _)| s)
    }
}

async fn hub_in(dir: &Path, idle: Duration) -> RunningHub {
    let mut options = HubOptions::new(dir, "test");
    options.port = 0;
    options.idle = idle;
    start(options, open).await.unwrap()
}

async fn hub(dir: &Path) -> RunningHub {
    hub_in(dir, Duration::from_secs(600)).await
}

struct Reply {
    status: u16,
    headers: HashMap<String, String>,
    body: Vec<u8>,
}

/// A raw HTTP/1.1 request, so the test controls every header (`Host` included).
async fn http(port: u16, method: &str, path: &str, headers: &[(&str, &str)], body: &[u8]) -> Reply {
    let mut stream = tokio::net::TcpStream::connect(("127.0.0.1", port))
        .await
        .unwrap();
    let mut request = format!("{method} {path} HTTP/1.1\r\nConnection: close\r\n");
    if !headers.iter().any(|(k, _)| k.eq_ignore_ascii_case("host")) {
        request.push_str(&format!("Host: 127.0.0.1:{port}\r\n"));
    }
    for (k, v) in headers {
        request.push_str(&format!("{k}: {v}\r\n"));
    }
    request.push_str(&format!("Content-Length: {}\r\n\r\n", body.len()));
    stream.write_all(request.as_bytes()).await.unwrap();
    stream.write_all(body).await.unwrap();
    let mut raw = Vec::new();
    stream.read_to_end(&mut raw).await.unwrap();
    let split = raw.windows(4).position(|w| w == b"\r\n\r\n").unwrap();
    let head = String::from_utf8(raw[..split].to_vec()).unwrap();
    let mut lines = head.split("\r\n");
    let status = lines
        .next()
        .unwrap()
        .split(' ')
        .nth(1)
        .unwrap()
        .parse()
        .unwrap();
    let headers: HashMap<String, String> = lines
        .filter_map(|l| l.split_once(": "))
        .map(|(k, v)| (k.to_ascii_lowercase(), v.to_owned()))
        .collect();
    let mut body = raw[split + 4..].to_vec();
    if headers
        .get("transfer-encoding")
        .is_some_and(|t| t == "chunked")
    {
        let mut plain = Vec::new();
        let mut rest = body.as_slice();
        loop {
            let end = rest.windows(2).position(|w| w == b"\r\n").unwrap();
            let size =
                usize::from_str_radix(std::str::from_utf8(&rest[..end]).unwrap(), 16).unwrap();
            if size == 0 {
                break;
            }
            plain.extend_from_slice(&rest[end + 2..end + 2 + size]);
            rest = &rest[end + 4 + size..];
        }
        body = plain;
    }
    Reply {
        status,
        headers,
        body,
    }
}

fn bearer(hub: &RunningHub) -> String {
    format!("Bearer {}", hub.token())
}

async fn add_workspace(hub: &RunningHub, id: &str, name: &str) -> Reply {
    let auth = bearer(hub);
    let body = serde_json::json!({ "id": id, "name": name }).to_string();
    http(
        hub.port(),
        "POST",
        "/hub/workspaces",
        &[
            ("Authorization", &auth),
            ("Content-Type", "application/json"),
        ],
        body.as_bytes(),
    )
    .await
}

type Socket =
    tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>>;

async fn socket(
    port: u16,
    workspace: &str,
    auth: Option<&str>,
) -> Result<Socket, tungstenite::Error> {
    let mut request = format!("ws://127.0.0.1:{port}/api/sync/{workspace}")
        .into_client_request()
        .unwrap();
    if let Some(auth) = auth {
        request
            .headers_mut()
            .insert("Authorization", auth.parse().unwrap());
    }
    tokio_tungstenite::connect_async(request)
        .await
        .map(|(s, _)| s)
}

async fn send(s: &mut Socket, message: ClientMessage) {
    s.send(Message::Binary(encode_client(&message).into()))
        .await
        .unwrap();
}

async fn hello(s: &mut Socket, device: &str) {
    send(
        s,
        ClientMessage::Hello {
            protocol: PROTOCOL_VERSION,
            mode: SyncMode::Replica,
            cursor: 0,
            device_id: device.into(),
            known: vec![],
        },
    )
    .await;
}

/// Server messages until `done` says so (or the socket closes: then the close frame).
async fn read_until(
    s: &mut Socket,
    done: impl Fn(&ServerMessage) -> bool,
) -> (Vec<ServerMessage>, Option<(u16, String)>) {
    let mut seen = Vec::new();
    loop {
        let next = tokio::time::timeout(Duration::from_secs(10), s.next())
            .await
            .expect("timed out");
        match next {
            Some(Ok(Message::Binary(data))) => {
                let message = decode_server(&data).unwrap();
                let stop = done(&message);
                seen.push(message);
                if stop {
                    return (seen, None);
                }
            }
            Some(Ok(Message::Close(frame))) => {
                return (
                    seen,
                    frame.map(|f| (u16::from(f.code), f.reason.to_string())),
                );
            }
            Some(Ok(_)) => {}
            Some(Err(_)) | None => return (seen, None),
        }
    }
}

fn edit(text: &str) -> Vec<u8> {
    let doc = Doc::new();
    let t = doc.get_or_insert_text("t");
    t.insert(&mut doc.transact_mut(), 0, text);
    doc.transact()
        .encode_state_as_update_v1(&StateVector::default())
}

fn contents(updates: &[Vec<u8>]) -> String {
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

fn files_under(dir: &Path) -> Vec<PathBuf> {
    let mut out = Vec::new();
    for entry in fs::read_dir(dir).unwrap() {
        let path = entry.unwrap().path();
        if path.is_dir() {
            out.extend(files_under(&path));
        } else {
            out.push(path);
        }
    }
    out
}

fn assert_no_marker(dir: &Path) {
    for path in files_under(dir) {
        let bytes = fs::read(&path).unwrap();
        assert!(
            !bytes.windows(MARKER.len()).any(|w| w == MARKER.as_bytes()),
            "plaintext in {}",
            path.display()
        );
    }
}

#[tokio::test]
async fn needs_the_token_and_a_loopback_host() {
    let dir = tempfile::tempdir().unwrap();
    let hub = hub(dir.path()).await;
    let port = hub.port();
    let auth = bearer(&hub);

    assert_eq!(http(port, "GET", "/hub/info", &[], b"").await.status, 401);
    let wrong = format!("Bearer {}", "0".repeat(64));
    assert_eq!(
        http(port, "GET", "/hub/info", &[("Authorization", &wrong)], b"")
            .await
            .status,
        401
    );
    let short = &auth[..auth.len() - 1];
    assert_eq!(
        http(port, "GET", "/hub/info", &[("Authorization", short)], b"")
            .await
            .status,
        401
    );
    // A rebound name, or another port, is refused even with the token.
    for host in [
        "evil.example:".to_owned() + &port.to_string(),
        "127.0.0.1:1".into(),
    ] {
        let reply = http(
            port,
            "GET",
            "/hub/info",
            &[("Authorization", &auth), ("Host", &host)],
            b"",
        )
        .await;
        assert_eq!(reply.status, 401, "{host}");
    }
    let local = format!("localhost:{port}");
    let reply = http(
        port,
        "GET",
        "/hub/info",
        &[("Authorization", &auth), ("Host", &local)],
        b"",
    )
    .await;
    assert_eq!(reply.status, 200);
    let info: serde_json::Value = serde_json::from_slice(&reply.body).unwrap();
    assert_eq!(info["sync"], PROTOCOL_VERSION);
    assert_eq!(info["api"], 1);
    assert_eq!(info["version"], "test");

    // The sync socket too.
    match socket(port, "w", None).await {
        Err(tungstenite::Error::Http(r)) => assert_eq!(r.status().as_u16(), 401),
        other => panic!("{:?}", other.map(|_| ())),
    }
    match socket(port, "bad%20id", Some(&auth)).await {
        Err(tungstenite::Error::Http(r)) => assert_eq!(r.status().as_u16(), 404),
        other => panic!("{:?}", other.map(|_| ())),
    }
    assert_eq!(
        http(port, "GET", "/nope", &[("Authorization", &auth)], b"")
            .await
            .status,
        404
    );
    hub.close().await;
}

#[tokio::test]
async fn one_hub_per_folder_and_it_cleans_up() {
    let dir = tempfile::tempdir().unwrap();
    let hub = hub(dir.path()).await;
    let file: HubFile =
        serde_json::from_slice(&fs::read(hub_file_path(dir.path())).unwrap()).unwrap();
    assert_eq!((file.port, file.token.as_str()), (hub.port(), hub.token()));
    assert_eq!(file.pid, std::process::id());
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mode = |p: &Path| fs::metadata(p).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode(&hub_file_path(dir.path())), 0o600);
        assert_eq!(mode(&lock_path(dir.path())), 0o600);
        assert_eq!(mode(dir.path()), 0o700);
        assert_eq!(mode(&store_dir(dir.path())), 0o700);
    }

    let mut options = HubOptions::new(dir.path(), "test");
    options.port = 0;
    match start(options, open).await {
        Err(HubError::Running(pid)) => assert_eq!(pid, Some(std::process::id())),
        other => panic!("{other:?}"),
    }
    // The second try didn't disturb the first.
    assert!(hub_file_path(dir.path()).exists());

    assert_eq!(add_workspace(&hub, "w", "Work").await.status, 201);
    hub.close().await;
    assert!(!hub_file_path(dir.path()).exists());
    assert!(!lock_path(dir.path()).exists());

    let again = self::hub(dir.path()).await;
    let auth = bearer(&again);
    assert_ne!(again.token(), file.token);
    let reply = http(
        again.port(),
        "GET",
        "/hub/info",
        &[("Authorization", &auth)],
        b"",
    )
    .await;
    let info: serde_json::Value = serde_json::from_slice(&reply.body).unwrap();
    assert_eq!(info["workspaces"][0]["name"], "Work");
    again.close().await;
}

#[tokio::test]
async fn syncs_between_apps_into_an_encrypted_log() {
    let dir = tempfile::tempdir().unwrap();
    let hub = hub(dir.path()).await;
    let auth = bearer(&hub);

    let mut a = socket(hub.port(), "w", Some(&auth)).await.unwrap();
    hello(&mut a, "a").await;
    read_until(&mut a, |m| matches!(m, ServerMessage::CaughtUp { .. })).await;
    send(
        &mut a,
        ClientMessage::Push {
            items: vec![PushItem {
                local_id: 1,
                doc_id: "page".into(),
                update: edit(MARKER),
                scope: Some("team".into()),
            }],
        },
    )
    .await;
    let (seen, _) = read_until(&mut a, |m| matches!(m, ServerMessage::Ack { .. })).await;
    let Some(ServerMessage::Ack { items }) = seen.last() else {
        panic!("{seen:?}")
    };
    assert_eq!((items[0].seq, items[0].denied), (1, false));
    assert_eq!(hub.connections(), 1);

    let mut b = socket(hub.port(), "w", Some(&auth)).await.unwrap();
    hello(&mut b, "b").await;
    let (seen, _) = read_until(&mut b, |m| matches!(m, ServerMessage::CaughtUp { .. })).await;
    let updates: Vec<Vec<u8>> = seen
        .iter()
        .flat_map(|m| match m {
            ServerMessage::Updates { items, .. } => {
                items.iter().map(|i| i.update.clone()).collect::<Vec<_>>()
            }
            _ => vec![],
        })
        .collect();
    assert_eq!(contents(&updates), MARKER);
    // The scope the app named for the new doc is kept for the server.
    assert_eq!(
        hub.log()
            .lock()
            .unwrap()
            .hub_doc_scope("w", "page")
            .unwrap()
            .as_deref(),
        Some("team")
    );

    // Text frames are refused, as on main.
    a.send(Message::Text("hi".into())).await.unwrap();
    let (_, closed) = read_until(&mut a, |_| false).await;
    assert_eq!(
        closed,
        Some((close_code::PROTOCOL, "Binary messages only".into()))
    );

    // Shutting down closes the rest as going away.
    let closing = tokio::spawn(async move { read_until(&mut b, |_| false).await.1 });
    hub.close().await;
    assert_eq!(
        closing.await.unwrap().map(|c| c.0),
        Some(close_code::GOING_AWAY)
    );
    assert_no_marker(dir.path());

    // It's all there next time.
    let store = open(&store_dir(dir.path())).unwrap();
    let rows = store.hub_since("w", 0, 10).unwrap();
    assert_eq!(contents(&[rows[0].data.clone()]), MARKER);
    assert_eq!(rows[0].device_id.as_deref(), Some("a"));
}

#[tokio::test]
async fn attachments_are_stored_encrypted() {
    let dir = tempfile::tempdir().unwrap();
    let hub = hub(dir.path()).await;
    let port = hub.port();
    let auth = bearer(&hub);
    let path = "/api/workspaces/w/files/abc.123";
    let content = format!("{MARKER} {}", "x".repeat(200_000));
    let put = |body: Vec<u8>, name: &'static str| {
        let auth = auth.clone();
        async move {
            http(
                port,
                "PUT",
                path,
                &[
                    ("Authorization", &auth),
                    ("x-file-name", name),
                    ("x-file-mime", "text/plain"),
                ],
                &body,
            )
            .await
        }
    };

    assert_eq!(put(content.clone().into_bytes(), "a").await.status, 404);
    assert_eq!(add_workspace(&hub, "w", "").await.status, 201);
    assert_eq!(add_workspace(&hub, "w", "").await.status, 200);
    assert_eq!(add_workspace(&hub, "../w", "").await.status, 400);
    assert_eq!(
        put(content.clone().into_bytes(), "notes%20%E2%9C%93.txt")
            .await
            .status,
        201
    );

    let head = http(port, "HEAD", path, &[("Authorization", &auth)], b"").await;
    assert_eq!(head.status, 200);
    assert_eq!(head.headers["content-length"], content.len().to_string());
    assert_eq!(head.headers["content-type"], "text/plain");
    assert_eq!(head.headers["x-content-type-options"], "nosniff");
    assert_eq!(head.headers["x-file-name"], "notes%20%E2%9C%93%2Etxt");
    assert!(head.body.is_empty());

    let got = http(port, "GET", path, &[("Authorization", &auth)], b"").await;
    assert_eq!(got.status, 200);
    assert_eq!(got.body, content.as_bytes());

    // Replaced whole by the same id.
    assert_eq!(put(b"second".to_vec(), "b").await.status, 201);
    let got = http(port, "GET", path, &[("Authorization", &auth)], b"").await;
    assert_eq!(got.body, b"second");

    for missing in [
        "/api/workspaces/w/files/nope",
        "/api/workspaces/v/files/abc.123",
    ] {
        let reply = http(port, "GET", missing, &[("Authorization", &auth)], b"").await;
        assert_eq!(reply.status, 404, "{missing}");
    }
    let bad = http(
        port,
        "GET",
        "/api/workspaces/w/files/a%2Fb",
        &[("Authorization", &auth)],
        b"",
    )
    .await;
    assert_eq!(bad.status, 404);

    hub.close().await;
    assert_no_marker(dir.path());
    // The bytes on disk are under files/, encrypted; the old version is gone.
    assert_eq!(
        fs::read_dir(store_dir(dir.path()).join("files"))
            .unwrap()
            .count(),
        1
    );
}

#[tokio::test]
async fn exits_when_idle_or_asked() {
    let dir = tempfile::tempdir().unwrap();
    let hub = hub_in(dir.path(), Duration::from_millis(300)).await;
    tokio::time::timeout(Duration::from_secs(10), hub.closed())
        .await
        .expect("didn't exit when idle");
    assert!(!hub_file_path(dir.path()).exists());

    // An open socket keeps it alive; /hub/shutdown ends it anyway.
    let hub = hub_in(dir.path(), Duration::from_millis(300)).await;
    let auth = bearer(&hub);
    let mut s = socket(hub.port(), "w", Some(&auth)).await.unwrap();
    hello(&mut s, "a").await;
    read_until(&mut s, |m| matches!(m, ServerMessage::CaughtUp { .. })).await;
    tokio::time::sleep(Duration::from_millis(800)).await;
    assert_eq!(hub.connections(), 1);
    let reply = http(
        hub.port(),
        "POST",
        "/hub/shutdown",
        &[("Authorization", &auth)],
        b"",
    )
    .await;
    assert_eq!(reply.status, 200);
    let (_, closed) = read_until(&mut s, |_| false).await;
    assert_eq!(closed.map(|c| c.0), Some(close_code::GOING_AWAY));
    tokio::time::timeout(Duration::from_secs(10), hub.closed())
        .await
        .expect("didn't shut down");
}

#[tokio::test]
async fn compacts_long_logs_on_the_way_out() {
    let dir = tempfile::tempdir().unwrap();
    let hub = hub(dir.path()).await;
    let auth = bearer(&hub);
    let mut s = socket(hub.port(), "w", Some(&auth)).await.unwrap();
    hello(&mut s, "a").await;
    read_until(&mut s, |m| matches!(m, ServerMessage::CaughtUp { .. })).await;

    // 60 edits to one doc, each building on the last; one to another.
    let doc = Doc::with_client_id(7);
    let text = doc.get_or_insert_text("t");
    let mut items = Vec::new();
    for i in 0..60u64 {
        let before = doc.transact().state_vector();
        text.push(&mut doc.transact_mut(), "a");
        items.push(PushItem {
            local_id: i + 1,
            doc_id: "long".into(),
            update: doc.transact().encode_state_as_update_v1(&before),
            scope: None,
        });
    }
    items.push(PushItem {
        local_id: 99,
        doc_id: "short".into(),
        update: edit("s"),
        scope: None,
    });
    send(&mut s, ClientMessage::Push { items }).await;
    read_until(&mut s, |m| matches!(m, ServerMessage::Ack { .. })).await;
    drop(s);
    hub.close().await;

    let store = open(&store_dir(dir.path())).unwrap();
    let rows = store.hub_since("w", 0, 100).unwrap();
    assert_eq!(
        rows.iter()
            .map(|r| (r.seq, r.doc_id.as_str()))
            .collect::<Vec<_>>(),
        vec![(61, "short"), (62, "long")]
    );
    assert_eq!(contents(&[rows[1].data.clone()]), "a".repeat(60));
    assert_eq!(store.hub_latest("w").unwrap(), 62);
}
