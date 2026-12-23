//! The C++ chunker must agree with the pure-Rust reference on everything (`--features cpp`).
#![cfg(feature = "cpp")]
#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::indexing_slicing,
    clippy::arithmetic_side_effects
)]

use proptest::prelude::*;
use ws_fast::{Backend, CdcParams, chunks, cut, native_gear, reference};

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
fn gear_tables_match() {
    assert_eq!(native_gear(), reference::GEAR);
}

#[test]
fn whole_file_tiles_and_matches() {
    let data = noise(4 << 20, 0x1234_5678);
    let p = CdcParams::attachments();
    let native: Vec<&[u8]> = chunks(&p, &data, Backend::Native).collect();
    let rust: Vec<&[u8]> = chunks(&p, &data, Backend::Rust).collect();
    assert_eq!(native, rust);
    assert_eq!(native.concat(), data);
    for c in &native[..native.len() - 1] {
        assert!(c.len() >= 2048 && c.len() <= 65536);
    }
}

#[test]
fn empty_and_zeros() {
    let p = CdcParams::attachments();
    assert_eq!(chunks(&p, &[], Backend::Native).count(), 0);
    assert_eq!(cut(&p, &[], true, Backend::Native), None);
    // All-zero input has no content cuts: every chunk is forced at max.
    let zeros = vec![0u8; 200_000];
    let lens: Vec<usize> = chunks(&p, &zeros, Backend::Native)
        .map(<[u8]>::len)
        .collect();
    let rust: Vec<usize> = chunks(&p, &zeros, Backend::Rust).map(<[u8]>::len).collect();
    assert_eq!(lens, rust);
}

proptest! {
    #![proptest_config(ProptestConfig::with_cases(256))]

    #[test]
    fn params_checks_agree(min in 0u32..5000, exp in 0u32..32, max in 0u32..(1 << 31)) {
        let avg = (1u32 << exp).wrapping_add(u32::from(exp % 3 == 0));
        prop_assert_eq!(CdcParams::new(min, avg, max), CdcParams::new_native(min, avg, max));
    }

    #[test]
    fn native_equals_reference(
        exp in 8u32..14,
        min_div in 2u32..8,
        max_mul in 2u32..9,
        len in 0usize..200_000,
        seed in any::<u64>(),
        last in any::<bool>(),
    ) {
        let avg = 1u32 << exp;
        let min = (avg / min_div).max(64);
        let max = avg * max_mul;
        let p = CdcParams::new(min, avg, max).unwrap();
        let data = noise(len, seed | 1);
        let mut rest = &data[..];
        loop {
            let a = cut(&p, rest, last, Backend::Native);
            let b = cut(&p, rest, last, Backend::Rust);
            prop_assert_eq!(a, b);
            let Some(n) = a else { break };
            prop_assert!(n <= rest.len() && n <= max as usize);
            rest = &rest[n..];
        }
    }

    #[test]
    fn arbitrary_bytes_agree(data in proptest::collection::vec(any::<u8>(), 0..20_000)) {
        let p = CdcParams::new(64, 256, 1024).unwrap();
        let native: Vec<&[u8]> = chunks(&p, &data, Backend::Native).collect();
        let rust: Vec<&[u8]> = chunks(&p, &data, Backend::Rust).collect();
        prop_assert_eq!(&native, &rust);
        prop_assert_eq!(native.concat(), data);
    }
}
