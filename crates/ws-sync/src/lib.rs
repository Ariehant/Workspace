//! The server side of Workspace sync (protocol v8) in safe Rust.
//!
//! A port of main's `SyncHub` (`packages/sync/src/hub.ts`): connections in replica, partial
//! and signal modes; catch-up from a cursor in batches merged per doc; pushes checked against
//! a [`DocPolicy`] and acknowledged; revokes, backfills and resets when access changes. The
//! host (the local hub, a server) owns the sockets and the [`LogStore`]; this crate owns the
//! protocol.
//!
//! What a [`Codec`] does with update bytes is the one thing that differs between hosts:
//!
//! - [`YjsCodec`] for plain Yjs. Every pushed update first passes [`yjs::is_valid_update`], a
//!   bounded reader of our own, because `yrs` (the Rust Yjs) reserves memory from counts it
//!   reads: measured, 25 crafted bytes make it allocate about 260 MB.
//! - [`SealedCodec`] for a blind E2E server: updates are `ws_crypto::update` envelopes, merged
//!   by bundling, since the server can't read them.
//!
//! Not ported yet: presence (`watch` is tracked, `awareness` is dropped) and online checks
//! (`ping`/`pong` are dropped). Both are relayed by main's hub between people; on one
//! computer they matter less, and they come next.

pub mod blind;
mod codec;
mod hub;
mod store;
pub mod yjs;

pub use codec::{Codec, SealedCodec, YjsCodec};
pub use hub::{
    Access, AccessChange, Changes, Connection, DocPolicy, Options, Peer, Reconcile, SyncHub,
};
pub use store::{LogStore, LoggedRow, MemoryLogStore, NewRow, StoreError};
