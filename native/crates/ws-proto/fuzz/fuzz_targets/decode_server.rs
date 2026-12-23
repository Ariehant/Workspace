#![no_main]
//! Anything a server could send: decoding never panics, and what decodes encodes back to
//! bytes that decode to the same message.
use libfuzzer_sys::fuzz_target;
use ws_proto::{decode_server, encode_server};

fuzz_target!(|data: &[u8]| {
    if let Ok(message) = decode_server(data) {
        let again = encode_server(&message);
        assert_eq!(decode_server(&again).ok(), Some(message));
    }
});
