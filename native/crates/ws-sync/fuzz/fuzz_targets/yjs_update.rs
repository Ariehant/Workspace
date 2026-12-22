//! The hub's update check, then what the hub does with what passes it: decode and merge with
//! yrs. Run with `-rss_limit_mb` and `-timeout` (CI does): an input that passes the check but
//! makes yrs use too much memory or time is a finding, as is any panic.
#![no_main]

use libfuzzer_sys::fuzz_target;
use ws_sync::{Codec, YjsCodec, yjs::is_valid_update};

/// `Y.encodeStateAsUpdate` of a doc with "hi" in text "t" (client 1).
const HONEST: &[u8] = &[1, 1, 1, 0, 4, 1, 1, 116, 2, 104, 105, 0];

fuzz_target!(|data: &[u8]| {
    if !is_valid_update(data) {
        return;
    }
    if YjsCodec.check(data) {
        // What the hub stored must merge: a stored update that can't would break every
        // catch-up of its doc.
        let merged = YjsCodec.merge(&[data, HONEST]).expect("a checked update didn't merge");
        assert!(is_valid_update(&merged));
    }
});
