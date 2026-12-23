//! Checks the Rust codec against vectors made by the TypeScript one (tools/gen-vectors.mjs).
#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing
)]

use serde_json::{Value, json};
use ws_proto::*;

fn load(name: &str) -> Value {
    let path = format!("{}/../../testdata/proto/{name}", env!("CARGO_MANIFEST_DIR"));
    serde_json::from_str(&std::fs::read_to_string(&path).expect(&path)).unwrap()
}

fn updates(items: &[DocUpdate]) -> Value {
    items
        .iter()
        .map(|i| json!({ "docId": i.doc_id, "update": hex::encode(&i.update) }))
        .collect()
}

/// The JSON shape the TS decoder returns (bytes as hex).
fn client_json(m: &ClientMessage) -> Value {
    match m {
        ClientMessage::Hello {
            protocol,
            mode,
            cursor,
            device_id,
            known,
        } => json!({ "type": "hello", "protocol": protocol, "mode": mode.as_str(),
            "cursor": cursor, "deviceId": device_id, "known": known }),
        ClientMessage::Push { items } => {
            json!({ "type": "push", "items": items.iter().map(|i| json!({
            "localId": i.local_id, "docId": i.doc_id, "update": hex::encode(&i.update), "scope": i.scope,
        })).collect::<Vec<_>>() })
        }
        ClientMessage::Open { doc_id } => json!({ "type": "open", "docId": doc_id }),
        ClientMessage::Close { doc_id } => json!({ "type": "close", "docId": doc_id }),
        ClientMessage::Watch { doc_id } => json!({ "type": "watch", "docId": doc_id }),
        ClientMessage::Unwatch { doc_id } => json!({ "type": "unwatch", "docId": doc_id }),
        ClientMessage::Awareness { doc_id, update } => {
            json!({ "type": "awareness", "docId": doc_id, "update": hex::encode(update) })
        }
        ClientMessage::Ping {
            doc_id,
            nonce,
            manual,
        } => json!({ "type": "ping", "docId": doc_id, "nonce": nonce, "manual": manual }),
        ClientMessage::Pong { ticket } => json!({ "type": "pong", "ticket": ticket }),
    }
}

fn server_json(m: &ServerMessage) -> Value {
    match m {
        ServerMessage::Updates { cursor, items } => {
            json!({ "type": "updates", "cursor": cursor, "items": updates(items) })
        }
        ServerMessage::CaughtUp { cursor } => json!({ "type": "caught-up", "cursor": cursor }),
        ServerMessage::Ack { items } => {
            json!({ "type": "ack", "items": items.iter().map(|i| json!({
            "localId": i.local_id, "seq": i.seq, "denied": i.denied })).collect::<Vec<_>>() })
        }
        ServerMessage::State { doc_id, update } => {
            json!({ "type": "state", "docId": doc_id, "update": hex::encode(update) })
        }
        ServerMessage::Refused { doc_id } => json!({ "type": "refused", "docId": doc_id }),
        ServerMessage::Access { scopes } => {
            json!({ "type": "access", "scopes": scopes.iter().map(|s| {
                let mut scope = json!({
                    "id": s.id, "kind": s.kind.as_str(), "name": s.name, "treeDoc": s.tree_doc,
                    "parent": s.parent, "role": s.role.as_str() });
                // TS leaves flags out when 0.
                if s.flags != 0 {
                    scope["flags"] = json!(s.flags);
                }
                scope
            }).collect::<Vec<_>>() })
        }
        ServerMessage::Backfill { items } => json!({ "type": "backfill", "items": updates(items) }),
        ServerMessage::Revoke { doc_ids, scopes } => {
            json!({ "type": "revoke", "docIds": doc_ids, "scopes": scopes })
        }
        ServerMessage::Awareness { doc_id, update } => {
            json!({ "type": "awareness", "docId": doc_id, "update": hex::encode(update) })
        }
        ServerMessage::Notify { payload } => json!({ "type": "notify", "payload": payload }),
        ServerMessage::Pinged {
            doc_id,
            ticket,
            from_id,
            from_name,
            manual,
        } => json!({ "type": "pinged", "docId": doc_id, "ticket": ticket, "fromId": from_id,
            "fromName": from_name, "manual": manual }),
        ServerMessage::Acked {
            nonce,
            user_id,
            name,
        } => json!({ "type": "acked", "nonce": nonce, "userId": user_id, "name": name }),
        ServerMessage::Error { code, message } => {
            json!({ "type": "error", "code": code, "message": message })
        }
    }
}

fn check<M>(
    file: &str,
    decode: fn(&[u8]) -> Result<M>,
    encode: fn(&M) -> Vec<u8>,
    to_json: fn(&M) -> Value,
) {
    let v = load(file);
    let ok = v["ok"].as_array().unwrap();
    assert!(!ok.is_empty());
    for case in ok {
        let wire = hex::decode(case["hex"].as_str().unwrap()).unwrap();
        let message =
            decode(&wire).unwrap_or_else(|e| panic!("{file}: {e} for {}", case["message"]["type"]));
        assert_eq!(to_json(&message), case["message"], "{file}: decoded form");
        assert_eq!(encode(&message), wire, "{file}: re-encoded bytes");
    }
    for case in v["bad"].as_array().unwrap() {
        let wire = hex::decode(case["hex"].as_str().unwrap()).unwrap();
        match (&case["error"], decode(&wire)) {
            (Value::Null, Ok(m)) => assert_eq!(encode(&m), wire, "{file}: accepted bad case"),
            (Value::String(expected), Err(e)) => {
                assert_eq!(&e.ts_message(), expected, "{file}: {}", case["hex"])
            }
            (expected, got) => panic!(
                "{file}: {} expected {expected}, got {:?}",
                case["hex"],
                got.map(|_| ())
            ),
        }
    }
}

#[test]
fn client_vectors() {
    check("client.json", decode_client, encode_client, client_json);
}

#[test]
fn server_vectors() {
    check("server.json", decode_server, encode_server, server_json);
}

/// Version 8 `access` messages (no flags, encrypted scopes left out) still decode.
#[test]
fn legacy_access_decodes() {
    let v = load("server.json");
    let legacy = v["legacy"].as_array().unwrap();
    assert!(!legacy.is_empty());
    for case in legacy {
        let wire = hex::decode(case["hex"].as_str().unwrap()).unwrap();
        assert_eq!(wire[0], 16, "a version 8 access message");
        let message = decode_server(&wire).unwrap();
        assert_eq!(server_json(&message), case["message"]);
    }
}

#[test]
fn limits_match_typescript() {
    let l = load("limits.json");
    assert_eq!(l["PROTOCOL_VERSION"], PROTOCOL_VERSION);
    assert_eq!(l["OLDEST_PROTOCOL_VERSION"], OLDEST_PROTOCOL_VERSION);
    assert_eq!(l["SCOPE_ENCRYPTED"], SCOPE_ENCRYPTED);
    assert_eq!(l["MAX_CLIENT_MESSAGE_BYTES"], MAX_CLIENT_MESSAGE_BYTES);
    assert_eq!(l["MAX_UPDATE_BYTES"], MAX_UPDATE_BYTES);
    assert_eq!(l["MAX_PUSH_ITEMS"], MAX_PUSH_ITEMS);
    assert_eq!(l["MAX_DOC_ID_LENGTH"], MAX_DOC_ID_LENGTH);
    assert_eq!(l["MAX_AWARENESS_BYTES"], MAX_AWARENESS_BYTES);
    assert_eq!(l["MAX_NOTIFY_BYTES"], MAX_NOTIFY_BYTES);
    assert_eq!(l["MAX_PING_ID_LENGTH"], MAX_PING_ID_LENGTH);
    assert_eq!(l["MAX_SCOPES"], MAX_SCOPES);
}
