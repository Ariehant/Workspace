//! Safe Rust over Workspace's C/C++ speed paths (`fast/`), each with a pure-Rust twin.
//!
//! Every C/C++ function has a pure-Rust reference here that must give the same answers
//! (property tests in `tests/`), and a benchmark against it (`cargo bench -p ws-fast
//! --features cpp`). The C/C++ path is the default only where it clearly wins.
//!
//! | function | C/C++ | pure Rust | default |
//! |---|---|---|---|
//! | FastCDC chunking | `fast/src/fastcdc.cpp` | [`reference`] | Rust (≈10% faster) |

#[cfg(feature = "cpp")]
mod ffi;
pub mod reference;

/// Same layout as `ws_cdc_params` in fast/include/ws_fast.h.
#[repr(C)]
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(crate) struct RawParams {
    pub min_size: u32,
    pub avg_size: u32,
    pub max_size: u32,
    pub mask_small: u64,
    pub mask_large: u64,
}

/// Content-defined chunking sizes.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct CdcParams(RawParams);

/// Which implementation does the work.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Default)]
pub enum Backend {
    /// The pure-Rust reference in [`reference`].
    #[default]
    Rust,
    /// fast/src/fastcdc.cpp, hardened C++20 (the `cpp` feature).
    #[cfg(feature = "cpp")]
    Native,
}

impl CdcParams {
    /// Needs 64 ≤ min < avg < max ≤ 2^30, with `avg` a power of two ≥ 256.
    pub fn new(min: u32, avg: u32, max: u32) -> Option<Self> {
        reference::params(min, avg, max).map(CdcParams)
    }

    /// The same check done by the C++ side (to test the two agree).
    #[cfg(feature = "cpp")]
    pub fn new_native(min: u32, avg: u32, max: u32) -> Option<Self> {
        ffi::params_init(min, avg, max).map(CdcParams)
    }

    /// 2 KiB / 8 KiB / 64 KiB: good for attachments.
    pub fn attachments() -> Self {
        CdcParams(reference::raw_params(2048, 8192, 65536))
    }

    pub fn min(&self) -> u32 {
        self.0.min_size
    }
    pub fn avg(&self) -> u32 {
        self.0.avg_size
    }
    pub fn max(&self) -> u32 {
        self.0.max_size
    }
}

/// The length of the next chunk at the start of `data`, or `None` when more bytes are
/// needed to decide (only when `last` is false) or `data` is empty. `last`: `data` runs to
/// the end of the input.
pub fn cut(params: &CdcParams, data: &[u8], last: bool, backend: Backend) -> Option<usize> {
    let n = match backend {
        Backend::Rust => reference::cut(&params.0, data, last),
        #[cfg(feature = "cpp")]
        Backend::Native => ffi::cut(&params.0, data, last),
    };
    (n != 0).then_some(n)
}

/// Splits a whole buffer into chunks.
pub fn chunks<'a>(params: &'a CdcParams, data: &'a [u8], backend: Backend) -> Chunks<'a> {
    Chunks {
        params,
        rest: data,
        backend,
    }
}

/// The iterator from [`chunks`].
#[derive(Debug)]
pub struct Chunks<'a> {
    params: &'a CdcParams,
    rest: &'a [u8],
    backend: Backend,
}

impl<'a> Iterator for Chunks<'a> {
    type Item = &'a [u8];
    fn next(&mut self) -> Option<&'a [u8]> {
        let n = cut(self.params, self.rest, true, self.backend)?;
        let (chunk, rest) = self.rest.split_at_checked(n)?;
        self.rest = rest;
        Some(chunk)
    }
}

/// The C++ gear table (to check the reference recomputes the same one).
#[cfg(feature = "cpp")]
pub fn native_gear() -> [u64; 256] {
    ffi::gear()
}
