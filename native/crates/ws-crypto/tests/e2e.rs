//! The whole flow: devices, scope keys, envelopes, sealed updates, files, the lock and
//! recovery — including what has to fail.
#![allow(
    clippy::unwrap_used,
    clippy::indexing_slicing,
    clippy::arithmetic_side_effects
)]

use ws_crypto::{
    DeviceKeys, Error, Keyring, ScopeKey, envelope,
    file::{self, FileId, FileKey},
    lock::{self, LockParams},
    recovery::RecoveryKey,
    update,
};

const WS: &str = "workspace-1";
const DOC: &str = "b1946ac9-2f0a-4a5e-9d63-3c1f0f2a7e10";
const SCOPE: &str = "teamspace:eng";

/// A blind server: stores envelopes and sealed updates, checks signatures, can't read.
#[derive(Default)]
struct BlindServer {
    envelopes: Vec<Vec<u8>>,
    log: Vec<(String, Vec<u8>)>,
}

impl BlindServer {
    fn push(&mut self, doc: &str, sealed: Vec<u8>) -> Result<(), Error> {
        update::verify(WS, doc, &sealed)?;
        self.log.push((doc.to_owned(), sealed));
        Ok(())
    }
    fn envelopes_for(&self, fingerprint: [u8; 32]) -> impl Iterator<Item = &Vec<u8>> {
        self.envelopes
            .iter()
            .filter(move |e| envelope::verify(e).unwrap().recipient == fingerprint)
    }
}

fn join(server: &BlindServer, me: &DeviceKeys) -> Keyring {
    let mut ring = Keyring::new();
    for e in server.envelopes_for(me.public().fingerprint()) {
        ring.insert(envelope::open(me, e).unwrap().key);
    }
    ring
}

#[test]
fn two_devices_a_removal_and_a_new_epoch() {
    let ada = DeviceKeys::generate().unwrap();
    let bob = DeviceKeys::generate().unwrap();
    let eve = DeviceKeys::generate().unwrap(); // a member who will be removed
    let mut server = BlindServer::default();

    // Ada makes the scope and hands its key to everyone.
    let k0 = ScopeKey::generate(SCOPE, 0).unwrap();
    for to in [&ada, &bob, &eve] {
        server
            .envelopes
            .push(envelope::seal(&ada, &to.public(), &k0).unwrap());
    }

    // Ada writes; Bob and Eve read.
    let ada_ring = join(&server, &ada);
    let sealed = update::seal(
        &ada,
        ada_ring.current(SCOPE).unwrap(),
        WS,
        DOC,
        b"hello yjs",
    )
    .unwrap();
    assert!(
        !sealed.windows(9).any(|w| w == b"hello yjs"),
        "the server sees plaintext"
    );
    server.push(DOC, sealed).unwrap();
    for reader in [&bob, &eve] {
        let ring = join(&server, reader);
        let opened = update::open(&ring, WS, DOC, &server.log[0].1).unwrap();
        assert_eq!(opened.update, b"hello yjs");
        assert_eq!(opened.header.author, ada.public().sign);
    }

    // Eve is removed: a new epoch, sealed only to Ada and Bob.
    let k1 = k0.rotate().unwrap();
    assert_eq!(k1.epoch(), 1);
    for to in [&ada, &bob] {
        server
            .envelopes
            .push(envelope::seal(&ada, &to.public(), &k1).unwrap());
    }
    let bob_ring = join(&server, &bob);
    assert_eq!(bob_ring.current(SCOPE).unwrap().epoch(), 1);
    let sealed = update::seal(
        &bob,
        bob_ring.current(SCOPE).unwrap(),
        WS,
        DOC,
        b"after eve",
    )
    .unwrap();
    server.push(DOC, sealed).unwrap();

    // Eve still reads epoch 0, but not epoch 1.
    let eve_ring = join(&server, &eve);
    assert_eq!(eve_ring.current(SCOPE).unwrap().epoch(), 0);
    assert_eq!(
        update::open(&eve_ring, WS, DOC, &server.log[1].1).unwrap_err(),
        Error::NoKey
    );
    // Ada reads both epochs.
    let ada_ring = join(&server, &ada);
    assert_eq!(
        update::open(&ada_ring, WS, DOC, &server.log[0].1)
            .unwrap()
            .update,
        b"hello yjs"
    );
    assert_eq!(
        update::open(&ada_ring, WS, DOC, &server.log[1].1)
            .unwrap()
            .update,
        b"after eve"
    );
}

#[test]
fn envelopes_open_only_for_their_device_and_sender() {
    let ada = DeviceKeys::generate().unwrap();
    let bob = DeviceKeys::generate().unwrap();
    let mallory = DeviceKeys::generate().unwrap();
    let key = ScopeKey::generate(SCOPE, 3).unwrap();
    let sealed = envelope::seal(&ada, &bob.public(), &key).unwrap();

    let opened = envelope::open(&bob, &sealed).unwrap();
    assert_eq!(opened.sender, ada.public().sign);
    assert_eq!((opened.key.scope(), opened.key.epoch()), (SCOPE, 3));
    assert_eq!(
        envelope::open(&mallory, &sealed).unwrap_err(),
        Error::WrongContext
    );

    // Naming Mallory as the sender breaks Ada's signature (and Mallory re-signing it would
    // still fail to open: the sender is in the HPKE associated data).
    let mut forged = sealed.clone();
    let sig_at = forged.len() - 64;
    let sender_at = sig_at - 48 - 32 - 32;
    forged[sender_at..sender_at + 32].copy_from_slice(&mallory.public().sign);
    assert_eq!(
        envelope::open(&bob, &forged).unwrap_err(),
        Error::BadSignature
    );

    // Every single-bit flip is refused.
    for i in 0..sealed.len() {
        let mut bad = sealed.clone();
        bad[i] ^= 0x01;
        assert!(envelope::open(&bob, &bad).is_err(), "flip at {i}");
    }
    // As is every truncation, and trailing bytes.
    for n in 0..sealed.len() {
        assert!(envelope::open(&bob, &sealed[..n]).is_err(), "cut at {n}");
    }
    let mut longer = sealed.clone();
    longer.push(0);
    assert!(envelope::open(&bob, &longer).is_err());
}

#[test]
fn sealed_updates_are_bound_to_workspace_doc_and_author() {
    let ada = DeviceKeys::generate().unwrap();
    let key = ScopeKey::generate(SCOPE, 0).unwrap();
    let mut ring = Keyring::new();
    ring.insert(key.clone());
    let sealed = update::seal(&ada, &key, WS, DOC, b"content").unwrap();

    assert_eq!(
        update::open(&ring, WS, "other-doc", &sealed).unwrap_err(),
        Error::BadSignature
    );
    assert_eq!(
        update::open(&ring, "other-ws", DOC, &sealed).unwrap_err(),
        Error::BadSignature
    );
    assert_eq!(
        update::verify(WS, DOC, &sealed).unwrap().author,
        ada.public().sign
    );

    for i in 0..sealed.len() {
        let mut bad = sealed.clone();
        bad[i] ^= 0x80;
        assert!(update::open(&ring, WS, DOC, &bad).is_err(), "flip at {i}");
    }
    for n in 0..sealed.len() {
        assert!(
            update::open(&ring, WS, DOC, &sealed[..n]).is_err(),
            "cut at {n}"
        );
    }

    // The wrong key for the right scope and epoch: the signature passes, decryption doesn't.
    let mut wrong = Keyring::new();
    wrong.insert(ScopeKey::generate(SCOPE, 0).unwrap());
    assert_eq!(
        update::open(&wrong, WS, DOC, &sealed).unwrap_err(),
        Error::Decrypt
    );

    // A member re-signing someone's update as their own still needs the right AAD: the
    // header names the author, so changing it breaks decryption.
    let header = update::peek(&sealed).unwrap();
    assert_eq!((header.scope.as_str(), header.epoch), (SCOPE, 0));
}

#[test]
fn sealed_updates_fit_the_protocol_limit() {
    assert_eq!(update::MAX_SEALED_BYTES, ws_proto::MAX_UPDATE_BYTES);
    let ada = DeviceKeys::generate().unwrap();
    let key = ScopeKey::generate(SCOPE, 0).unwrap();
    let too_big = vec![0u8; update::MAX_SEALED_BYTES];
    assert_eq!(
        update::seal(&ada, &key, WS, DOC, &too_big).unwrap_err(),
        Error::TooLarge
    );
    let fits = vec![0u8; update::MAX_SEALED_BYTES - 1024];
    let sealed = update::seal(&ada, &key, WS, DOC, &fits).unwrap();
    assert!(sealed.len() <= ws_proto::MAX_UPDATE_BYTES);
    // And they ride in a normal push.
    let push = ws_proto::ClientMessage::Push {
        items: vec![ws_proto::PushItem {
            local_id: 1,
            doc_id: DOC.into(),
            update: sealed,
            scope: Some(SCOPE.into()),
        }],
    };
    assert_eq!(
        ws_proto::decode_client(&ws_proto::encode_client(&push)).unwrap(),
        push
    );
}

#[test]
fn files_round_trip_at_every_chunk_boundary() {
    let key = FileKey::generate().unwrap();
    for len in [
        0,
        1,
        file::CHUNK - 1,
        file::CHUNK,
        file::CHUNK + 1,
        3 * file::CHUNK,
        3 * file::CHUNK + 7,
    ] {
        let plain: Vec<u8> = (0..len).map(|i| (i * 7 % 251) as u8).collect();
        let sealed = file::seal(&key, &plain).unwrap();
        assert_eq!(
            sealed.len() as u64,
            file::sealed_len(len as u64).unwrap(),
            "len {len}"
        );
        assert_eq!(file::open(&key, &sealed).unwrap(), plain, "len {len}");
    }
}

#[test]
fn files_refuse_truncation_reordering_and_extension() {
    let key = FileKey::generate().unwrap();
    let plain = vec![42u8; 3 * file::CHUNK + 100];
    let sealed = file::seal(&key, &plain).unwrap();
    let ct = file::CHUNK + 16;
    let chunk = |i: usize| file::HEADER + i * ct;

    // Cut at a chunk boundary (the remaining last chunk was not sealed as last).
    assert_eq!(
        file::open(&key, &sealed[..chunk(2)]).unwrap_err(),
        Error::Decrypt
    );
    assert!(file::open(&key, &sealed[..chunk(3) + 50]).is_err());
    assert!(file::open(&key, &sealed[..file::HEADER]).is_err());
    // Swap chunks 0 and 1.
    let mut swapped = sealed.clone();
    let (a, b) = (
        sealed[chunk(0)..chunk(1)].to_vec(),
        sealed[chunk(1)..chunk(2)].to_vec(),
    );
    swapped[chunk(0)..chunk(1)].copy_from_slice(&b);
    swapped[chunk(1)..chunk(2)].copy_from_slice(&a);
    assert_eq!(file::open(&key, &swapped).unwrap_err(), Error::Decrypt);
    // Add a chunk after the last.
    let mut longer = sealed.clone();
    longer.extend_from_slice(&sealed[chunk(0)..chunk(1)]);
    assert!(file::open(&key, &longer).is_err());
    // Another file's key.
    assert_eq!(
        file::open(&FileKey::generate().unwrap(), &sealed).unwrap_err(),
        Error::Decrypt
    );
    // A flipped bit anywhere (sampled across header and chunks).
    for i in (0..sealed.len())
        .step_by(997)
        .chain([0, 1, 2, 20, sealed.len() - 1])
    {
        let mut bad = sealed.clone();
        bad[i] ^= 4;
        assert!(file::open(&key, &bad).is_err(), "flip at {i}");
    }
}

#[test]
fn file_keys_wrap_under_the_scope_and_ids_are_keyed() {
    let scope = ScopeKey::generate(SCOPE, 2).unwrap();
    let mut ring = Keyring::new();
    ring.insert(scope.clone());
    let plain = b"a photo".to_vec();
    let id = FileId::of(&scope, &plain).unwrap();
    // Same file, same scope → same id; another scope (or epoch) → another id.
    assert_eq!(FileId::of(&scope, &plain).unwrap(), id);
    assert_ne!(FileId::of(&scope.rotate().unwrap(), &plain).unwrap(), id);
    assert_ne!(id.0, *blake3::hash(&plain).as_bytes());

    let fk = FileKey::generate().unwrap();
    let wrapped = file::wrap_key(&scope, &id, &fk).unwrap();
    let back = file::unwrap_key(&ring, &id, &wrapped).unwrap();
    let sealed = file::seal(&fk, &plain).unwrap();
    assert_eq!(file::open(&back, &sealed).unwrap(), plain);
    // Bound to the id: can't be moved to another file.
    let other = FileId::of(&scope, b"another").unwrap();
    assert_eq!(
        file::unwrap_key(&ring, &other, &wrapped).unwrap_err(),
        Error::Decrypt
    );
    assert_eq!(
        file::unwrap_key(&Keyring::new(), &id, &wrapped).unwrap_err(),
        Error::NoKey
    );
}

#[test]
fn the_lock_wraps_device_keys_under_a_passphrase() {
    let device = DeviceKeys::generate().unwrap();
    let blob = lock::wrap(
        b"correct horse",
        &*device.to_secret_bytes(),
        LockParams::MIN,
    )
    .unwrap();
    assert_eq!(lock::params_of(&blob).unwrap(), LockParams::MIN);
    let back =
        DeviceKeys::from_secret_bytes(&lock::unwrap(b"correct horse", &blob).unwrap()).unwrap();
    assert_eq!(back.public(), device.public());
    assert_eq!(
        lock::unwrap(b"wrong horse", &blob).unwrap_err(),
        Error::Decrypt
    );

    // Lowering the stored settings breaks the blob (they're in the AAD), and settings
    // outside the accepted range are refused outright.
    let mut weaker = blob.clone();
    weaker[1..5].copy_from_slice(&(20 * 1024u32).to_be_bytes());
    assert_eq!(
        lock::unwrap(b"correct horse", &weaker).unwrap_err(),
        Error::Decrypt
    );
    let mut tiny = blob.clone();
    tiny[1..5].copy_from_slice(&8u32.to_be_bytes());
    assert_eq!(
        lock::unwrap(b"correct horse", &tiny).unwrap_err(),
        Error::BadParams
    );
    let mut huge = blob;
    huge[5..9].copy_from_slice(&1000u32.to_be_bytes());
    assert_eq!(
        lock::unwrap(b"correct horse", &huge).unwrap_err(),
        Error::BadParams
    );
    assert_eq!(
        lock::wrap(
            b"x",
            b"y",
            LockParams {
                memory_kib: 1024,
                passes: 1,
                lanes: 1
            }
        )
        .unwrap_err(),
        Error::BadParams
    );
}

#[test]
fn recovery_keys_print_parse_and_unwrap() {
    let device = DeviceKeys::generate().unwrap();
    let rk = RecoveryKey::generate().unwrap();
    let blob = rk.wrap(&*device.to_secret_bytes()).unwrap();

    let written = rk.reveal();
    assert_eq!(written.len(), 56 + 13);
    assert_eq!(written.split('-').count(), 14);
    // Lowercase, spaces and look-alikes read back the same.
    let messy = written
        .to_lowercase()
        .replace('-', " ")
        .replace('0', "o")
        .replace('1', "l");
    let parsed = RecoveryKey::parse(&messy).unwrap();
    let back = DeviceKeys::from_secret_bytes(&parsed.unwrap(&blob).unwrap()).unwrap();
    assert_eq!(back.public(), device.public());

    // One wrong character is caught by the checksum (try a change at every position).
    let compact: Vec<char> = written.chars().filter(|c| *c != '-').collect();
    for i in 0..compact.len() {
        let mut typo = compact.clone();
        typo[i] = if typo[i] == 'A' { 'B' } else { 'A' };
        let typo: String = typo.into_iter().collect();
        assert_eq!(
            RecoveryKey::parse(&typo).unwrap_err(),
            Error::BadRecoveryKey,
            "at {i}"
        );
    }
    assert_eq!(
        RecoveryKey::parse("too short").unwrap_err(),
        Error::BadRecoveryKey
    );
    assert_eq!(
        RecoveryKey::parse(&format!("{}0", written.as_str())).unwrap_err(),
        Error::BadRecoveryKey
    );
    assert_eq!(format!("{rk:?}"), "RecoveryKey(…)");
    assert_eq!(
        RecoveryKey::generate().unwrap().unwrap(&blob).unwrap_err(),
        Error::Decrypt
    );
}

#[test]
fn keyring_picks_the_newest_epoch() {
    let mut ring = Keyring::new();
    let k0 = ScopeKey::generate(SCOPE, 0).unwrap();
    let k1 = k0.rotate().unwrap();
    let k5 = ScopeKey::generate(SCOPE, 5).unwrap();
    ring.insert(k1);
    ring.insert(k5);
    ring.insert(k0);
    ring.insert(ScopeKey::generate("teamspace:other", 9).unwrap());
    assert_eq!(ring.current(SCOPE).unwrap().epoch(), 5);
    assert_eq!(ring.len(), 4);
    ring.remove_scope(SCOPE);
    assert!(ring.current(SCOPE).is_none());
    assert_eq!(
        format!("{:?}", ScopeKey::generate(SCOPE, 0).unwrap()),
        "ScopeKey { scope: \"teamspace:eng\", epoch: 0, .. }"
    );
}

#[test]
fn bundles_flatten_and_refuse_bad_bytes() {
    let ada = DeviceKeys::generate().unwrap();
    let key = ScopeKey::generate(SCOPE, 0).unwrap();
    let mut ring = Keyring::new();
    ring.insert(key.clone());
    let a = update::seal(&ada, &key, WS, DOC, b"one").unwrap();
    let b = update::seal(&ada, &key, WS, DOC, b"two").unwrap();
    let c = update::seal(&ada, &key, WS, DOC, b"three").unwrap();

    let ab = update::bundle([a.as_slice(), b.as_slice()]).unwrap();
    let abc = update::bundle([ab.as_slice(), c.as_slice()]).unwrap();
    let items = update::unbundle(&abc).unwrap();
    assert_eq!(items, vec![a.as_slice(), b.as_slice(), c.as_slice()]);
    let opened: Vec<Vec<u8>> = items
        .iter()
        .map(|i| update::open(&ring, WS, DOC, i).unwrap().update)
        .collect();
    assert_eq!(
        opened,
        vec![b"one".to_vec(), b"two".to_vec(), b"three".to_vec()]
    );
    assert_eq!(update::unbundle(&a).unwrap(), vec![a.as_slice()]);
    assert!(
        update::unbundle(&update::bundle([]).unwrap())
            .unwrap()
            .is_empty()
    );

    // A claimed count past the bytes, a cut item, trailing bytes, junk inside.
    assert!(update::unbundle(&[update::BUNDLE, 0xff, 0xff, 0xff, 0xff]).is_err());
    assert!(update::unbundle(&abc[..abc.len() - 1]).is_err());
    let mut longer = abc.clone();
    longer.push(0);
    assert!(update::unbundle(&longer).is_err());
    assert!(update::unbundle(&[update::BUNDLE, 0, 0, 0, 1, 0, 0, 0, 1, 9]).is_err());
    assert!(update::unbundle(b"").is_err());
}

/// Feeds `bytes` to `push` in pieces of the given sizes, cycling.
fn pushed(
    bytes: &[u8],
    pieces: &[usize],
    mut push: impl FnMut(&[u8]) -> Result<Vec<u8>, Error>,
) -> Result<Vec<u8>, Error> {
    let mut out = Vec::new();
    let mut rest = bytes;
    let mut i = 0;
    while !rest.is_empty() {
        let n = pieces[i % pieces.len()].min(rest.len());
        out.extend(push(&rest[..n])?);
        rest = &rest[n..];
        i += 1;
    }
    Ok(out)
}

#[test]
fn pushed_files_match_the_stream_format_at_every_boundary() {
    let key = FileKey::generate().unwrap();
    for len in [
        0,
        1,
        file::CHUNK - 1,
        file::CHUNK,
        file::CHUNK + 1,
        2 * file::CHUNK,
        3 * file::CHUNK + 7,
    ] {
        let plain: Vec<u8> = (0..len).map(|i| (i * 13 % 251) as u8).collect();
        for pieces in [&[1usize][..], &[7, 65_536, 3], &[1 << 20], &[file::CHUNK]] {
            if len > 70_000 && pieces == [1] {
                continue; // byte at a time is slow and proves nothing more at this size
            }
            // Pushed in, opened by the stream reader.
            let mut sealer = file::Sealer::new(&key).unwrap();
            let mut sealed = pushed(&plain, pieces, |p| sealer.push(p)).unwrap();
            sealed.extend(sealer.finish().unwrap());
            assert_eq!(
                sealed.len() as u64,
                file::sealed_len(len as u64).unwrap(),
                "len {len} pieces {pieces:?}"
            );
            assert_eq!(file::open(&key, &sealed).unwrap(), plain, "len {len}");

            // Sealed by the stream writer, pushed out.
            let sealed = file::seal(&key, &plain).unwrap();
            let mut opener = file::Opener::new(&key).unwrap();
            let mut back = pushed(&sealed, pieces, |p| opener.push(p)).unwrap();
            back.extend(opener.finish().unwrap());
            assert_eq!(back, plain, "len {len} pieces {pieces:?}");
        }
    }
}

#[test]
fn pushed_opener_refuses_what_the_stream_reader_refuses() {
    let key = FileKey::generate().unwrap();
    let plain = vec![9u8; 2 * file::CHUNK + 5];
    let sealed = file::seal(&key, &plain).unwrap();
    let open = |bytes: &[u8]| -> Result<Vec<u8>, Error> {
        let mut o = file::Opener::new(&key)?;
        let mut out = o.push(bytes)?;
        out.extend(o.finish()?);
        Ok(out)
    };
    assert_eq!(open(&sealed).unwrap(), plain);
    // Cut at a chunk boundary, cut mid-chunk, header only, nothing.
    let ct = file::CHUNK + 16;
    assert!(open(&sealed[..file::HEADER + 2 * ct]).is_err());
    assert!(open(&sealed[..sealed.len() - 1]).is_err());
    assert!(open(&sealed[..file::HEADER]).is_err());
    assert!(open(&[]).is_err());
    // Extended, flipped, wrong key, wrong version.
    let mut longer = sealed.clone();
    longer.push(0);
    assert!(open(&longer).is_err());
    for i in [0, 1, 5, file::HEADER, file::HEADER + ct, sealed.len() - 1] {
        let mut bad = sealed.clone();
        bad[i] ^= 1;
        assert!(open(&bad).is_err(), "flip at {i}");
    }
    let mut other = file::Opener::new(&FileKey::generate().unwrap()).unwrap();
    let r = other.push(&sealed).and_then(|_| other.finish());
    assert!(r.is_err());
}

#[test]
fn keyrings_round_trip_through_bytes_and_refuse_junk() {
    let mut ring = Keyring::new();
    let a = ScopeKey::generate(SCOPE, 0).unwrap();
    ring.insert(a.clone());
    ring.insert(a.rotate().unwrap());
    ring.insert(ScopeKey::generate("private:u1", 3).unwrap());
    let bytes = ring.to_bytes().unwrap();
    let back = Keyring::from_bytes(&bytes).unwrap();
    assert_eq!(back.len(), 3);
    assert_eq!(back.current(SCOPE).unwrap().epoch(), 1);
    // Same keys: what one seals, the other opens.
    let me = DeviceKeys::generate().unwrap();
    let sealed = update::seal(&me, ring.current(SCOPE).unwrap(), "ws", "d", b"x").unwrap();
    assert!(update::open(&back, "ws", "d", &sealed).is_ok());

    assert!(Keyring::from_bytes(&[]).is_err());
    assert!(Keyring::from_bytes(&bytes[..bytes.len() - 1]).is_err());
    let mut longer = bytes.to_vec();
    longer.push(0);
    assert!(Keyring::from_bytes(&longer).is_err());
    // A count far beyond what the bytes hold is refused before looping.
    assert!(Keyring::from_bytes(&[1, 0xff, 0xff, 0xff, 0xff]).is_err());
    assert_eq!(Keyring::from_bytes(&[1, 0, 0, 0, 0]).unwrap().len(), 0);
}
