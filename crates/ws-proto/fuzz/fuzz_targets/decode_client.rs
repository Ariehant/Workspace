#![no_main]
//! Anything a client could send: decoding never panics, and what decodes encodes back to
//! bytes that decode to the same message.
use libfuzzer_sys::fuzz_target;
use ws_proto::{decode_client, encode_client};

fuzz_target!(|data: &[u8]| {
    if let Ok(message) = decode_client(data) {
        let again = encode_client(&message);
        assert_eq!(decode_client(&again).ok(), Some(message));
    }
});
