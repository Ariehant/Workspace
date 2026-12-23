//! Reading and writing through the caller's pointers: the only `unsafe` in this crate besides
//! the `extern "C"` signatures. Each function checks what can be checked (NULL, alignment,
//! lengths that can't be a real slice) and documents what the caller must promise.
#![allow(unsafe_code)]

use core::panic::AssertUnwindSafe;
use zeroize::Zeroize;

use crate::{WsBuffer, WsStatus};

pub(crate) type R<T> = Result<T, WsStatus>;

/// Runs an export's body, turning errors into status codes and catching panics.
pub(crate) fn guard(body: impl FnOnce() -> R<()>) -> WsStatus {
    match std::panic::catch_unwind(AssertUnwindSafe(body)) {
        Ok(Ok(())) => WsStatus::Ok,
        Ok(Err(status)) => status,
        Err(_) => WsStatus::Panic,
    }
}

/// `len` bytes at `ptr` (NULL is fine when `len` is 0).
///
/// # Safety
/// Unless NULL, `ptr` points to `len` readable bytes that stay valid and unchanged for `'a`.
pub(crate) unsafe fn bytes<'a>(ptr: *const u8, len: usize) -> R<&'a [u8]> {
    if len == 0 {
        return Ok(&[]);
    }
    if ptr.is_null() {
        return Err(WsStatus::Null);
    }
    if isize::try_from(len).is_err() {
        return Err(WsStatus::OutOfRange);
    }
    // SAFETY: not NULL, a length a slice can have, and the caller promises `len` readable
    // bytes for 'a (u8 has no alignment).
    Ok(unsafe { core::slice::from_raw_parts(ptr, len) })
}

/// A UTF-8 string of `len` bytes at `ptr`.
///
/// # Safety
/// As [`bytes`].
pub(crate) unsafe fn text<'a>(ptr: *const u8, len: usize) -> R<&'a str> {
    // SAFETY: the caller's promise is passed on.
    let raw = unsafe { bytes(ptr, len) }?;
    core::str::from_utf8(raw).map_err(|_| WsStatus::Utf8)
}

/// Exactly `N` bytes at `ptr`.
///
/// # Safety
/// `ptr` points to `N` readable bytes valid for `'a`.
pub(crate) unsafe fn array<'a, const N: usize>(ptr: *const u8) -> R<&'a [u8; N]> {
    if ptr.is_null() {
        return Err(WsStatus::Null);
    }
    // SAFETY: not NULL; [u8; N] has alignment 1; the caller promises N readable bytes.
    Ok(unsafe { &*ptr.cast::<[u8; N]>() })
}

/// The handle at `ptr`.
///
/// # Safety
/// Unless NULL, `ptr` came from this library for this type and hasn't been freed.
pub(crate) unsafe fn handle<'a, T>(ptr: *const T) -> R<&'a T> {
    if ptr.is_null() || !ptr.is_aligned() {
        return Err(WsStatus::Null);
    }
    // SAFETY: not NULL, aligned, and the caller promises a live handle of this type.
    Ok(unsafe { &*ptr })
}

/// The handle at `ptr`, to change.
///
/// # Safety
/// As [`handle`], and no one else uses it meanwhile.
pub(crate) unsafe fn handle_mut<'a, T>(ptr: *mut T) -> R<&'a mut T> {
    if ptr.is_null() || !ptr.is_aligned() {
        return Err(WsStatus::Null);
    }
    // SAFETY: not NULL, aligned, a live handle the caller lets us change alone.
    Ok(unsafe { &mut *ptr })
}

/// Writes `value` to `*out` without reading or dropping what was there.
///
/// # Safety
/// Unless NULL, `out` points to writable memory for a `T`.
pub(crate) unsafe fn write<T>(out: *mut T, value: T) -> R<()> {
    if out.is_null() || !out.is_aligned() {
        return Err(WsStatus::Null);
    }
    // SAFETY: not NULL, aligned and writable (the caller's promise); `write` doesn't read
    // or drop the old contents, which may be uninitialised.
    unsafe { out.write(value) };
    Ok(())
}

/// Copies `src` to the `N` bytes at `out`.
///
/// # Safety
/// Unless NULL, `out` points to `N` writable bytes not overlapping `src`.
pub(crate) unsafe fn write_array<const N: usize>(out: *mut u8, src: &[u8; N]) -> R<()> {
    if out.is_null() {
        return Err(WsStatus::Null);
    }
    // SAFETY: not NULL, N writable bytes (the caller's promise), and `src` is our own memory,
    // so they don't overlap.
    unsafe { core::ptr::copy_nonoverlapping(src.as_ptr(), out, N) };
    Ok(())
}

/// A new handle.
pub(crate) fn into_handle<T>(value: T) -> *mut T {
    Box::into_raw(Box::new(value))
}

/// Frees a handle (NULL is fine).
///
/// # Safety
/// Unless NULL, `ptr` came from [`into_handle`] for this type and isn't used again.
pub(crate) unsafe fn free_handle<T>(ptr: *mut T) {
    if !ptr.is_null() {
        // SAFETY: made by Box::into_raw for this T, freed only once (the caller's promise).
        drop(unsafe { Box::from_raw(ptr) });
    }
}

/// Bytes as a buffer the caller frees with `ws_buffer_free`.
pub(crate) fn into_buffer(bytes: Vec<u8>) -> WsBuffer {
    if bytes.is_empty() {
        return WsBuffer::EMPTY;
    }
    // A boxed slice's capacity is its length, so ws_buffer_free can rebuild it from len.
    let boxed = bytes.into_boxed_slice();
    let len = boxed.len();
    WsBuffer {
        data: Box::into_raw(boxed).cast::<u8>(),
        len,
    }
}

/// Zeroizes and frees a buffer, leaving it empty (NULL, or an empty buffer, is fine).
///
/// # Safety
/// Unless NULL, `buf` points to a `WsBuffer` that this library filled and that wasn't changed
/// or freed since.
pub(crate) unsafe fn free_buffer(buf: *mut WsBuffer) {
    if buf.is_null() || !buf.is_aligned() {
        return;
    }
    // SAFETY: not NULL, aligned, a WsBuffer (the caller's promise).
    let buf = unsafe { &mut *buf };
    if !buf.data.is_null() && buf.len > 0 {
        let slice = core::ptr::slice_from_raw_parts_mut(buf.data, buf.len);
        // SAFETY: data/len came from into_buffer's Box<[u8]> (the caller's promise), so this
        // rebuilds exactly that box, once: the fields are cleared right after.
        let mut boxed = unsafe { Box::from_raw(slice) };
        boxed.zeroize();
        drop(boxed);
    }
    *buf = WsBuffer::EMPTY;
}
