//! Property tests: every message survives a round trip, and no input makes the decoders panic.
#![allow(clippy::unwrap_used)]

use proptest::prelude::*;
use ws_proto::*;

fn safe_int() -> impl Strategy<Value = u64> {
    prop_oneof![0u64..300, 0..=MAX_SAFE_INTEGER]
}

/// Strings of at most `max` UTF-16 units (non-empty for doc ids).
fn text(max: usize, non_empty: bool) -> impl Strategy<Value = String> {
    let min = usize::from(non_empty);
    proptest::collection::vec(any::<char>(), min..=max / 2)
        .prop_filter("utf16 length", move |cs| {
            cs.iter().map(|c| c.len_utf16()).sum::<usize>() <= max
        })
        .prop_map(|cs| cs.into_iter().collect())
}

fn doc() -> impl Strategy<Value = String> {
    text(MAX_DOC_ID_LENGTH, true)
}

fn blob(max: usize) -> impl Strategy<Value = Vec<u8>> {
    proptest::collection::vec(any::<u8>(), 0..max)
}

fn mode() -> impl Strategy<Value = SyncMode> {
    prop_oneof![
        Just(SyncMode::Replica),
        Just(SyncMode::Partial),
        Just(SyncMode::Signal)
    ]
}

fn client() -> impl Strategy<Value = ClientMessage> {
    prop_oneof![
        (
            safe_int(),
            mode(),
            safe_int(),
            text(128, false),
            proptest::collection::vec(text(128, false), 0..5)
        )
            .prop_map(
                |(protocol, mode, cursor, device_id, known)| ClientMessage::Hello {
                    protocol,
                    mode,
                    cursor,
                    device_id,
                    known
                }
            ),
        proptest::collection::vec(
            (safe_int(), doc(), blob(600), proptest::option::of(doc())),
            1..8
        )
        .prop_map(|items| ClientMessage::Push {
            items: items
                .into_iter()
                .map(|(local_id, doc_id, update, scope)| PushItem {
                    local_id,
                    doc_id,
                    update,
                    scope
                })
                .collect()
        }),
        doc().prop_map(|doc_id| ClientMessage::Open { doc_id }),
        doc().prop_map(|doc_id| ClientMessage::Close { doc_id }),
        doc().prop_map(|doc_id| ClientMessage::Watch { doc_id }),
        doc().prop_map(|doc_id| ClientMessage::Unwatch { doc_id }),
        (doc(), blob(600)).prop_map(|(doc_id, update)| ClientMessage::Awareness { doc_id, update }),
        (doc(), text(64, false), any::<bool>()).prop_map(|(doc_id, nonce, manual)| {
            ClientMessage::Ping {
                doc_id,
                nonce,
                manual,
            }
        }),
        text(64, false).prop_map(|ticket| ClientMessage::Pong { ticket }),
    ]
}

fn server() -> impl Strategy<Value = ServerMessage> {
    let updates = || {
        proptest::collection::vec((doc(), blob(300)), 0..5).prop_map(|v| {
            v.into_iter()
                .map(|(doc_id, update)| DocUpdate { doc_id, update })
                .collect::<Vec<_>>()
        })
    };
    let kind = prop_oneof![
        Just(ScopeKind::Teamspace),
        Just(ScopeKind::Private),
        Just(ScopeKind::Shared)
    ];
    let role = prop_oneof![
        Just(ScopeRole::Full),
        Just(ScopeRole::Edit),
        Just(ScopeRole::Comment),
        Just(ScopeRole::View),
        Just(ScopeRole::Content),
        Just(ScopeRole::Create)
    ];
    prop_oneof![
        (safe_int(), updates())
            .prop_map(|(cursor, items)| ServerMessage::Updates { cursor, items }),
        safe_int().prop_map(|cursor| ServerMessage::CaughtUp { cursor }),
        proptest::collection::vec((safe_int(), safe_int(), any::<bool>()), 0..5).prop_map(|v| {
            ServerMessage::Ack {
                items: v
                    .into_iter()
                    .map(|(local_id, seq, denied)| AckItem {
                        local_id,
                        seq,
                        denied,
                    })
                    .collect(),
            }
        }),
        (doc(), blob(600)).prop_map(|(doc_id, update)| ServerMessage::State { doc_id, update }),
        doc().prop_map(|doc_id| ServerMessage::Refused { doc_id }),
        proptest::collection::vec(
            (
                text(128, false),
                kind,
                text(200, false),
                doc(),
                text(128, false),
                role,
                0..=SCOPE_ENCRYPTED
            ),
            0..4
        )
        .prop_map(|v| ServerMessage::Access {
            scopes: v
                .into_iter()
                .map(
                    |(id, kind, name, tree_doc, parent, role, flags)| AccessScope {
                        id,
                        kind,
                        name,
                        tree_doc,
                        parent,
                        role,
                        flags
                    }
                )
                .collect()
        }),
        updates().prop_map(|items| ServerMessage::Backfill { items }),
        (
            proptest::collection::vec(doc(), 0..4),
            proptest::collection::vec(text(128, false), 0..4)
        )
            .prop_map(|(doc_ids, scopes)| ServerMessage::Revoke { doc_ids, scopes }),
        (doc(), blob(600)).prop_map(|(doc_id, update)| ServerMessage::Awareness { doc_id, update }),
        text(500, false).prop_map(|payload| ServerMessage::Notify { payload }),
        (
            doc(),
            text(64, false),
            text(128, false),
            text(200, false),
            any::<bool>()
        )
            .prop_map(|(doc_id, ticket, from_id, from_name, manual)| {
                ServerMessage::Pinged {
                    doc_id,
                    ticket,
                    from_id,
                    from_name,
                    manual,
                }
            }),
        (text(64, false), text(128, false), text(200, false)).prop_map(|(nonce, user_id, name)| {
            ServerMessage::Acked {
                nonce,
                user_id,
                name,
            }
        }),
        (text(64, false), text(1000, false))
            .prop_map(|(code, message)| ServerMessage::Error { code, message }),
    ]
}

/// What decoding gives back: an empty push scope comes back as none.
fn canonical(m: ClientMessage) -> ClientMessage {
    match m {
        ClientMessage::Push { items } => ClientMessage::Push {
            items: items
                .into_iter()
                .map(|mut i| {
                    i.scope = i.scope.filter(|s| !s.is_empty());
                    i
                })
                .collect(),
        },
        other => other,
    }
}

proptest! {
    #![proptest_config(ProptestConfig::with_cases(512))]

    #[test]
    fn client_round_trip(m in client()) {
        let wire = encode_client(&m);
        prop_assert_eq!(decode_client(&wire).unwrap(), canonical(m));
    }

    #[test]
    fn server_round_trip(m in server()) {
        let wire = encode_server(&m);
        prop_assert_eq!(decode_server(&wire).unwrap(), m);
    }

    #[test]
    fn garbage_never_panics(data in blob(2048)) {
        let _ = decode_client(&data);
        let _ = decode_server(&data);
    }

    /// Flipping or cutting a valid message either still decodes (to something that encodes
    /// back the same, when canonical) or is refused; it never panics.
    #[test]
    fn mutations_never_panic(m in client(), at in any::<prop::sample::Index>(), bit in 0u8..8, cut in any::<bool>()) {
        let mut wire = encode_client(&m);
        let i = at.index(wire.len());
        if cut { wire.truncate(i) } else if let Some(b) = wire.get_mut(i) { *b ^= 1 << bit }
        let _ = decode_client(&wire);
    }
}
