//! Tiny, checked byte readers and writers for our formats (big-endian, u16-length-prefixed).

use crate::{Error, MAX_ID_BYTES, Result};

#[derive(Debug, Default)]
pub(crate) struct Out(pub(crate) Vec<u8>);

impl Out {
    pub(crate) fn u8(&mut self, v: u8) -> &mut Self {
        self.0.push(v);
        self
    }
    pub(crate) fn u32(&mut self, v: u32) -> &mut Self {
        self.0.extend_from_slice(&v.to_be_bytes());
        self
    }
    pub(crate) fn raw(&mut self, v: &[u8]) -> &mut Self {
        self.0.extend_from_slice(v);
        self
    }
    /// u32-length-prefixed bytes.
    pub(crate) fn bytes32(&mut self, v: &[u8]) -> Result<&mut Self> {
        let len = u32::try_from(v.len()).map_err(|_| Error::TooLarge)?;
        self.u32(len);
        self.0.extend_from_slice(v);
        Ok(self)
    }
    /// A length-prefixed id (refused past [`MAX_ID_BYTES`]).
    pub(crate) fn id(&mut self, v: &str) -> Result<&mut Self> {
        let len = u16::try_from(v.len()).map_err(|_| Error::TooLarge)?;
        if v.len() > MAX_ID_BYTES {
            return Err(Error::TooLarge);
        }
        self.0.extend_from_slice(&len.to_be_bytes());
        self.0.extend_from_slice(v.as_bytes());
        Ok(self)
    }
}

#[derive(Debug)]
pub(crate) struct In<'a>(pub(crate) &'a [u8]);

impl<'a> In<'a> {
    pub(crate) fn new(bytes: &'a [u8]) -> Self {
        In(bytes)
    }
    pub(crate) fn remaining(&self) -> usize {
        self.0.len()
    }
    pub(crate) fn bytes32(&mut self) -> Result<&'a [u8]> {
        let len = usize::try_from(self.u32()?).map_err(|_| Error::Malformed)?;
        self.take(len)
    }
    pub(crate) fn take(&mut self, n: usize) -> Result<&'a [u8]> {
        let (head, rest) = self.0.split_at_checked(n).ok_or(Error::Malformed)?;
        self.0 = rest;
        Ok(head)
    }
    pub(crate) fn array<const N: usize>(&mut self) -> Result<[u8; N]> {
        self.take(N)?.try_into().map_err(|_| Error::Malformed)
    }
    pub(crate) fn u8(&mut self) -> Result<u8> {
        Ok(u8::from_be_bytes(self.array()?))
    }
    pub(crate) fn u32(&mut self) -> Result<u32> {
        Ok(u32::from_be_bytes(self.array()?))
    }
    pub(crate) fn id(&mut self) -> Result<&'a str> {
        let len = usize::from(u16::from_be_bytes(self.array()?));
        if len > MAX_ID_BYTES {
            return Err(Error::Malformed);
        }
        core::str::from_utf8(self.take(len)?).map_err(|_| Error::Malformed)
    }
    /// Everything but the last `n` bytes, and those `n`.
    pub(crate) fn split_tail(self, n: usize) -> Result<(&'a [u8], &'a [u8])> {
        let at = self.0.len().checked_sub(n).ok_or(Error::Malformed)?;
        self.0.split_at_checked(at).ok_or(Error::Malformed)
    }
    pub(crate) fn rest(self) -> &'a [u8] {
        self.0
    }
    pub(crate) fn end(&self) -> Result<()> {
        match self.0.is_empty() {
            true => Ok(()),
            false => Err(Error::Malformed),
        }
    }
}
