//! The pure-Rust chunker on its own (the default build).
#![allow(
    clippy::unwrap_used,
    clippy::indexing_slicing,
    clippy::arithmetic_side_effects
)]

use proptest::prelude::*;
use ws_fast::{Backend, CdcParams, chunks, cut};

fn noise(len: usize, mut seed: u64) -> Vec<u8> {
    (0..len)
        .map(|_| {
            seed ^= seed << 13;
            seed ^= seed >> 7;
            seed ^= seed << 17;
            seed as u8
        })
        .collect()
}

#[test]
fn params_are_checked() {
    assert!(CdcParams::new(2048, 8192, 65536).is_some());
    assert!(CdcParams::new(63, 256, 1024).is_none(), "min too small");
    assert!(CdcParams::new(64, 255, 1024).is_none(), "avg too small");
    assert!(
        CdcParams::new(64, 300, 1024).is_none(),
        "avg not a power of two"
    );
    assert!(CdcParams::new(256, 256, 1024).is_none(), "min == avg");
    assert!(CdcParams::new(64, 1024, 1024).is_none(), "avg == max");
    assert!(
        CdcParams::new(64, 1024, (1 << 30) + 1).is_none(),
        "max too big"
    );
    assert_eq!(
        Some(CdcParams::attachments()),
        CdcParams::new(2048, 8192, 65536)
    );
}

#[test]
fn sizes_stay_in_bounds() {
    let data = noise(4 << 20, 0x1234_5678);
    let p = CdcParams::attachments();
    let all: Vec<&[u8]> = chunks(&p, &data, Backend::Rust).collect();
    assert_eq!(all.concat(), data);
    for c in &all[..all.len() - 1] {
        assert!((2048..=65536).contains(&c.len()));
    }
    let avg = data.len() / all.len();
    assert!((6000..14000).contains(&avg), "average {avg}");
}

#[test]
fn an_insert_moves_only_nearby_cuts() {
    let p = CdcParams::attachments();
    let a = noise(2 << 20, 7);
    let mut b = a.clone();
    b.splice(100_000..100_000, *b"hello");
    let cuts = |d: &[u8]| {
        let mut at = 0usize;
        chunks(&p, d, Backend::Rust)
            .map(|c| {
                at += c.len();
                at
            })
            .collect::<Vec<_>>()
    };
    let (ca, cb) = (cuts(&a), cuts(&b));
    let later_a: Vec<usize> = ca.iter().copied().filter(|&c| c > 200_000).collect();
    let later_b: Vec<usize> = cb
        .iter()
        .copied()
        .filter(|&c| c > 200_005)
        .map(|c| c - 5)
        .collect();
    assert_eq!(later_a, later_b);
}

#[test]
fn empty_input() {
    let p = CdcParams::attachments();
    assert_eq!(chunks(&p, &[], Backend::Rust).count(), 0);
    assert_eq!(cut(&p, &[], true, Backend::Rust), None);
    assert_eq!(cut(&p, &[1, 2, 3], false, Backend::Rust), None);
    assert_eq!(cut(&p, &[1, 2, 3], true, Backend::Rust), Some(3));
}

proptest! {
    #[test]
    fn streaming_agrees_with_whole(len in 0usize..300_000, seed in any::<u64>(), step in 1000usize..70_000) {
        // Feeding the bytes in pieces finds the same cuts as having them all at once.
        let p = CdcParams::attachments();
        let data = noise(len, seed | 1);
        let whole: Vec<usize> = chunks(&p, &data, Backend::Rust).map(<[u8]>::len).collect();
        let mut got = Vec::new();
        let (mut start, mut have) = (0usize, 0usize);
        loop {
            let last = have == data.len();
            match cut(&p, &data[start..have], last, Backend::Rust) {
                Some(n) => { got.push(n); start += n; }
                None if last => break,
                None => have = (have + step).min(data.len()),
            }
        }
        prop_assert_eq!(got, whole);
    }
}
