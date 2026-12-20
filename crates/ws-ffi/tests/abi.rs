//! The C ABI, called the way C would call it.
#![allow(
    unsafe_code,
    clippy::undocumented_unsafe_blocks,
    clippy::multiple_unsafe_ops_per_block
)]
#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::indexing_slicing,
    clippy::panic
)]

use core::ffi::CStr;
use core::ptr::{null, null_mut};

use ws_ffi::*;

const WS: &[u8] = b"ws-1";
const DOC: &[u8] = b"doc-1";

fn ok(status: WsStatus) {
    assert_eq!(status, WsStatus::Ok, "{}", message(status));
}

fn message(status: WsStatus) -> String {
    unsafe { CStr::from_ptr(ws_status_message(status as i32)) }
        .to_str()
        .unwrap()
        .to_owned()
}

/// A buffer the library filled, as bytes, freed after.
fn take(mut buf: WsBuffer) -> Vec<u8> {
    let out = if buf.data.is_null() {
        Vec::new()
    } else {
        unsafe { core::slice::from_raw_parts(buf.data, buf.len) }.to_vec()
    };
    unsafe { ws_buffer_free(&mut buf) };
    assert!(buf.data.is_null() && buf.len == 0);
    out
}

fn empty() -> WsBuffer {
    WsBuffer {
        data: null_mut(),
        len: 0,
    }
}

fn device() -> *mut WsDevice {
    let mut d = null_mut();
    ok(unsafe { ws_device_generate(&mut d) });
    assert!(!d.is_null());
    d
}

fn public(d: *const WsDevice) -> [u8; 64] {
    let mut p = [0u8; 64];
    ok(unsafe { ws_device_public(d, p.as_mut_ptr()) });
    p
}

fn scope_key(scope: &[u8], epoch: u32) -> *mut WsScopeKey {
    let mut k = null_mut();
    ok(unsafe { ws_scope_key_generate(scope.as_ptr(), scope.len(), epoch, &mut k) });
    k
}

fn seal(author: *const WsDevice, key: *const WsScopeKey, doc: &[u8], update: &[u8]) -> Vec<u8> {
    let mut out = empty();
    ok(unsafe {
        ws_update_seal(
            author,
            key,
            WS.as_ptr(),
            WS.len(),
            doc.as_ptr(),
            doc.len(),
            update.as_ptr(),
            update.len(),
            &mut out,
        )
    });
    take(out)
}

fn open(
    ring: *const WsKeyring,
    doc: &[u8],
    sealed: &[u8],
) -> Result<(WsHeader, Vec<u8>), WsStatus> {
    let mut header = core::mem::MaybeUninit::<WsHeader>::uninit();
    let mut out = empty();
    let status = unsafe {
        ws_update_open(
            ring,
            WS.as_ptr(),
            WS.len(),
            doc.as_ptr(),
            doc.len(),
            sealed.as_ptr(),
            sealed.len(),
            header.as_mut_ptr(),
            &mut out,
        )
    };
    let update = take(out);
    if status != WsStatus::Ok {
        assert!(update.is_empty());
        return Err(status);
    }
    Ok((unsafe { header.assume_init() }, update))
}

#[test]
fn versions_and_messages() {
    assert_eq!(ws_abi_version(), WS_ABI_VERSION);
    let v = unsafe { CStr::from_ptr(ws_version()) }.to_str().unwrap();
    assert_eq!(v, env!("CARGO_PKG_VERSION"));
    for code in 0..14 {
        let status = WsStatus::from_code(code).unwrap();
        assert!(!message(status).is_empty());
    }
    let unknown = unsafe { CStr::from_ptr(ws_status_message(99)) };
    assert_eq!(unknown.to_str().unwrap(), "unknown status");
    assert!(WsStatus::from_code(-1).is_none());
}

#[test]
fn devices_round_trip_through_their_secret() {
    let d = device();
    let mut secret = empty();
    ok(unsafe { ws_device_secret(d, &mut secret) });
    let bytes = take(secret);
    assert_eq!(bytes.len(), WS_DEVICE_SECRET_BYTES);
    let mut again = null_mut();
    ok(unsafe { ws_device_from_secret(bytes.as_ptr(), bytes.len(), &mut again) });
    assert_eq!(public(d), public(again));

    let mut fp = [0u8; 32];
    ok(unsafe { ws_public_fingerprint(public(d).as_ptr(), fp.as_mut_ptr()) });
    assert_ne!(fp, [0u8; 32]);
    let mut code = empty();
    ok(unsafe { ws_public_safety_code(public(d).as_ptr(), &mut code) });
    let code = String::from_utf8(take(code)).unwrap();
    assert_eq!(code.split_whitespace().count(), 12, "{code}");

    // A secret of the wrong length.
    let mut bad = d;
    assert_eq!(
        unsafe { ws_device_from_secret(bytes.as_ptr(), 63, &mut bad) },
        WsStatus::Malformed
    );
    assert!(bad.is_null(), "the out-handle is cleared on failure");
    unsafe {
        ws_device_free(d);
        ws_device_free(again);
        ws_device_free(null_mut());
    }
}

#[test]
fn the_whole_road_two_devices() {
    let alice = device();
    let bob = device();
    let key = scope_key(b"team", 0);

    // Alice seals the scope key to Bob; Bob opens it and learns it came from Alice.
    let mut env = empty();
    ok(unsafe { ws_envelope_seal(alice, public(bob).as_ptr(), key, &mut env) });
    let env = take(env);
    let mut bobs_key = null_mut();
    let mut sender = [0u8; 32];
    ok(unsafe {
        ws_envelope_open(
            bob,
            env.as_ptr(),
            env.len(),
            &mut bobs_key,
            sender.as_mut_ptr(),
        )
    });
    assert_eq!(sender, public(alice)[..32]);
    let mut epoch = 99;
    ok(unsafe { ws_scope_key_epoch(bobs_key, &mut epoch) });
    assert_eq!(epoch, 0);
    // Not for Alice.
    let mut wrong = null_mut();
    assert_eq!(
        unsafe { ws_envelope_open(alice, env.as_ptr(), env.len(), &mut wrong, null_mut()) },
        WsStatus::WrongContext
    );
    assert!(wrong.is_null());

    let mut ring = null_mut();
    ok(unsafe { ws_keyring_new(&mut ring) });
    ok(unsafe { ws_keyring_insert(ring, bobs_key) });
    unsafe { ws_scope_key_free(bobs_key) };

    // Alice writes; anyone can verify; Bob reads.
    let sealed = seal(alice, key, DOC, b"yjs update bytes");
    let mut header = core::mem::MaybeUninit::<WsHeader>::uninit();
    ok(unsafe {
        ws_update_verify(
            WS.as_ptr(),
            WS.len(),
            DOC.as_ptr(),
            DOC.len(),
            sealed.as_ptr(),
            sealed.len(),
            header.as_mut_ptr(),
        )
    });
    let header = unsafe { header.assume_init() };
    assert_eq!(&header.scope[..header.scope_len], b"team");
    assert_eq!(header.epoch, 0);
    assert_eq!(header.author, public(alice)[..32]);
    let (opened_header, update) = open(ring, DOC, &sealed).unwrap();
    assert_eq!(update, b"yjs update bytes");
    assert_eq!(opened_header.author, header.author);

    // Moved to another doc, or changed: refused.
    assert_eq!(
        open(ring, b"doc-2", &sealed).unwrap_err(),
        WsStatus::BadSignature
    );
    let mut tampered = sealed.clone();
    let mid = tampered.len() / 2;
    tampered[mid] ^= 1;
    assert!(matches!(
        open(ring, DOC, &tampered),
        Err(WsStatus::BadSignature | WsStatus::Malformed)
    ));
    assert_eq!(
        unsafe {
            ws_update_verify(
                WS.as_ptr(),
                WS.len(),
                b"doc-2".as_ptr(),
                5,
                sealed.as_ptr(),
                sealed.len(),
                null_mut(),
            )
        },
        WsStatus::BadSignature
    );

    // After a removal the key rotates: Bob (not given the new epoch) can't read new updates.
    let mut next = null_mut();
    ok(unsafe { ws_scope_key_rotate(key, &mut next) });
    let newer = seal(alice, next, DOC, b"after removal");
    assert_eq!(open(ring, DOC, &newer).unwrap_err(), WsStatus::NoKey);

    // Bundles: one sealed update counts as one, pointing into the input.
    let mut count = 0;
    ok(unsafe { ws_bundle_count(sealed.as_ptr(), sealed.len(), &mut count) });
    assert_eq!(count, 1);
    let mut item = null();
    let mut item_len = 0;
    ok(unsafe { ws_bundle_item(sealed.as_ptr(), sealed.len(), 0, &mut item, &mut item_len) });
    assert_eq!((item, item_len), (sealed.as_ptr(), sealed.len()));
    assert_eq!(
        unsafe { ws_bundle_item(sealed.as_ptr(), sealed.len(), 1, &mut item, &mut item_len) },
        WsStatus::OutOfRange
    );
    let both = ws_crypto::update::bundle([sealed.as_slice(), newer.as_slice()]).unwrap();
    ok(unsafe { ws_bundle_count(both.as_ptr(), both.len(), &mut count) });
    assert_eq!(count, 2);
    ok(unsafe { ws_bundle_item(both.as_ptr(), both.len(), 1, &mut item, &mut item_len) });
    assert_eq!(
        unsafe { core::slice::from_raw_parts(item, item_len) },
        newer.as_slice()
    );
    assert_eq!(
        unsafe { ws_bundle_count(b"junk".as_ptr(), 4, &mut count) },
        WsStatus::Malformed
    );

    unsafe {
        ws_keyring_free(ring);
        ws_scope_key_free(key);
        ws_scope_key_free(next);
        ws_device_free(alice);
        ws_device_free(bob);
    }
}

#[test]
fn bad_pointers_and_strings_are_refused() {
    let d = device();
    let key = scope_key(b"s", 0);
    let mut out = empty();
    // NULL handles and out-parameters.
    assert_eq!(unsafe { ws_device_generate(null_mut()) }, WsStatus::Null);
    assert_eq!(
        unsafe { ws_device_public(null(), [0u8; 64].as_mut_ptr()) },
        WsStatus::Null
    );
    assert_eq!(unsafe { ws_device_public(d, null_mut()) }, WsStatus::Null);
    assert_eq!(
        unsafe {
            ws_update_seal(
                d,
                key,
                WS.as_ptr(),
                WS.len(),
                DOC.as_ptr(),
                DOC.len(),
                b"x".as_ptr(),
                1,
                null_mut(),
            )
        },
        WsStatus::Null
    );
    // NULL with a length.
    assert_eq!(
        unsafe {
            ws_update_seal(
                d,
                key,
                null(),
                4,
                DOC.as_ptr(),
                DOC.len(),
                b"x".as_ptr(),
                1,
                &mut out,
            )
        },
        WsStatus::Null
    );
    assert!(out.data.is_null());
    // NULL with length 0 is an empty input (an empty workspace id isn't allowed, though).
    assert_eq!(
        unsafe {
            ws_update_seal(
                d,
                key,
                null(),
                0,
                DOC.as_ptr(),
                DOC.len(),
                b"x".as_ptr(),
                1,
                &mut out,
            )
        },
        WsStatus::Malformed
    );
    let sealed_empty = seal(d, key, DOC, b"");
    assert!(!sealed_empty.is_empty());
    // Not UTF-8.
    let bad = [0xff, 0xfe];
    assert_eq!(
        unsafe {
            ws_update_seal(
                d,
                key,
                bad.as_ptr(),
                2,
                DOC.as_ptr(),
                DOC.len(),
                b"x".as_ptr(),
                1,
                &mut out,
            )
        },
        WsStatus::Utf8
    );
    // A length no slice can have.
    assert_eq!(
        unsafe { ws_bundle_count(b"x".as_ptr(), usize::MAX, &mut 0) },
        WsStatus::OutOfRange
    );
    // Too long a scope id.
    let long = vec![b'a'; WS_MAX_ID_BYTES + 1];
    let mut k = null_mut();
    assert_eq!(
        unsafe { ws_scope_key_generate(long.as_ptr(), long.len(), 0, &mut k) },
        WsStatus::Malformed
    );
    // Freeing twice through the same WsBuffer is harmless (it's emptied the first time).
    let mut secret = empty();
    ok(unsafe { ws_device_secret(d, &mut secret) });
    unsafe {
        ws_buffer_free(&mut secret);
        ws_buffer_free(&mut secret);
        ws_buffer_free(null_mut());
        ws_scope_key_free(key);
        ws_device_free(d);
    }
}

#[test]
fn protocol_checks() {
    let hello = ws_proto::encode_client(&ws_proto::ClientMessage::Open { doc_id: "d".into() });
    ok(unsafe { ws_proto_check_client(hello.as_ptr(), hello.len()) });
    assert_eq!(
        unsafe { ws_proto_check_server(hello.as_ptr(), hello.len()) },
        WsStatus::Malformed
    );
    let caught_up = ws_proto::encode_server(&ws_proto::ServerMessage::CaughtUp { cursor: 7 });
    ok(unsafe { ws_proto_check_server(caught_up.as_ptr(), caught_up.len()) });
    assert_eq!(
        unsafe { ws_proto_check_client(null(), 0) },
        WsStatus::Malformed
    );
    assert_eq!(
        unsafe { ws_proto_check_client(b"\xff\xff".as_ptr(), 2) },
        WsStatus::Malformed
    );
}
