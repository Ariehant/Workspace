//! The bounded update check against real Yjs (testdata/yjs/updates.json, made by
//! tools/gen-yjs-vectors.mjs from main's Yjs), and against arbitrary bytes.
#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::indexing_slicing,
    clippy::arithmetic_side_effects
)]

use proptest::prelude::*;
use serde_json::Value;
use ws_sync::{Codec, YjsCodec, yjs::is_valid_update};
use yrs::{Update, updates::decoder::Decode};

fn hex(s: &str) -> Vec<u8> {
    (0..s.len())
        .step_by(2)
        .map(|i| u8::from_str_radix(&s[i..i + 2], 16).unwrap())
        .collect()
}

fn vectors() -> Value {
    let path = concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../testdata/yjs/updates.json"
    );
    serde_json::from_str(&std::fs::read_to_string(path).unwrap()).unwrap()
}

#[test]
fn accepts_every_update_yjs_makes() {
    let v = vectors();
    for h in v["honest"].as_array().unwrap() {
        let bytes = hex(h["hex"].as_str().unwrap());
        let name = h["name"].as_str().unwrap();
        if name.contains("(refused)") {
            assert!(!is_valid_update(&bytes), "accepted {name}");
            continue;
        }
        assert!(is_valid_update(&bytes), "refused honest update: {name}");
        assert!(
            YjsCodec.check(&bytes),
            "codec refused honest update: {name}"
        );
    }
}

#[test]
fn never_accepts_what_yjs_refuses() {
    let v = vectors();
    let (mut both, mut stricter) = (0, Vec::new());
    for c in v["cases"].as_array().unwrap() {
        let bytes = hex(c["hex"].as_str().unwrap());
        let js = c["js"].as_bool().unwrap();
        let ours = is_valid_update(&bytes);
        let note = c["note"].as_str().unwrap_or("");
        assert!(
            !ours || js,
            "accepted bytes Yjs refuses ({note}): {}",
            c["hex"]
        );
        if js && ours {
            both += 1;
        } else if js {
            stricter.push(note.to_owned());
        }
    }
    // Stricter than Yjs only where we mean to be: nothing honest, just the deep nesting, GC info
    // bytes with flag bits (which mutations make often), and whatever mutation produced bytes
    // Yjs reads only by luck (e.g. past-the-end reads).
    assert!(stricter.iter().any(|n| n == "any nested 200 deep"));
    assert!(stricter.iter().any(|n| n == "gc with flag bits"));
    assert!(both > 300, "only {both} cases accepted by both");
    assert!(
        stricter.len() < 100,
        "{} cases Yjs accepts are refused: {stricter:?}",
        stricter.len()
    );
}

#[test]
fn bounds_struct_counts() {
    // One group of 1M + 1 two-byte GC structs: well-formed, but over the budget.
    let mut b = vec![1];
    let mut n: u64 = 1_000_001;
    loop {
        let byte = (n & 0x7f) as u8;
        n >>= 7;
        if n == 0 {
            b.push(byte);
            break;
        }
        b.push(byte | 0x80);
    }
    b.extend([7, 0]);
    for _ in 0..1_000_001 {
        b.extend([0, 1]);
    }
    b.push(0);
    assert!(!is_valid_update(&b));
}

proptest! {
    #![proptest_config(ProptestConfig::with_cases(2000))]

    #[test]
    fn arbitrary_bytes_never_panic_and_what_passes_decodes(bytes in proptest::collection::vec(any::<u8>(), 0..256)) {
        if is_valid_update(&bytes) {
            // What passes our check, yrs may still refuse (its numbers are 32-bit), but it
            // must not misbehave on it.
            let _ = Update::decode_v1(&bytes);
        }
    }
}
