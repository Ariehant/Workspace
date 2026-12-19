//! The raw C ABI of fast/include/ws_fast.h, and the only `unsafe` in this crate.
#![allow(unsafe_code)]

use crate::RawParams as CdcParams;

unsafe extern "C" {
    fn ws_cdc_params_init(out: *mut CdcParams, min: u32, avg: u32, max: u32) -> i32;
    fn ws_cdc_cut(params: *const CdcParams, data: *const u8, len: usize, last: i32) -> usize;
    fn ws_cdc_gear() -> *const u64;
}

pub(crate) fn params_init(min: u32, avg: u32, max: u32) -> Option<CdcParams> {
    let mut out = CdcParams::default();
    // SAFETY: `out` is a valid, writable, properly aligned CdcParams (same layout as the C
    // struct, #[repr(C)]); the function writes only through that pointer and keeps nothing.
    let status = unsafe { ws_cdc_params_init(&mut out, min, avg, max) };
    (status == 0).then_some(out)
}

pub(crate) fn cut(params: &CdcParams, data: &[u8], last: bool) -> usize {
    // SAFETY: `params` came from params_init (a valid struct); `data` is a live slice and we
    // pass its exact pointer and length, which the C side never reads past; nothing is kept
    // after the call returns.
    let n = unsafe { ws_cdc_cut(params, data.as_ptr(), data.len(), i32::from(last)) };
    // The C contract: never more than len. Checked anyway, so a bug there can't become an
    // out-of-bounds slice here.
    n.min(data.len())
}

pub(crate) fn gear() -> [u64; 256] {
    // SAFETY: takes no arguments and only returns the address of a static table.
    let ptr = unsafe { ws_cdc_gear() };
    // SAFETY: that pointer is to a static, immutable, aligned array of 256 u64 that lives
    // for the whole program, so a 256-long shared slice over it is valid.
    let table: &'static [u64] = unsafe { core::slice::from_raw_parts(ptr, 256) };
    let mut out = [0u64; 256];
    out.copy_from_slice(table);
    out
}
