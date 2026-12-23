//! What the hub does with update bytes it doesn't otherwise look into: check them, merge a
//! doc's updates into one, and stand for an empty doc.

use crate::yjs;
use ws_crypto::update;
use yrs::{Update, updates::decoder::Decode};

/// How a log's updates are checked and merged.
pub trait Codec: Send + Sync + 'static {
    /// Whether a pushed update may be stored.
    fn check(&self, update: &[u8]) -> bool;
    /// One update standing for all of `updates` (in order). Only called on updates that
    /// passed [`Codec::check`].
    fn merge(&self, updates: &[&[u8]]) -> Option<Vec<u8>>;
    /// A doc with nothing in it.
    fn empty(&self) -> Vec<u8>;
}

/// Plain Yjs updates (the local hub, main's server).
///
/// Every push passes [`yjs::is_valid_update`] first (bounded, allocation-free), and only then
/// `yrs`, so `yrs` never sees bytes whose counts don't fit their length. An update `yrs` can't
/// decode, or re-encodes into one Yjs can't read, is refused at the door rather than stored,
/// where it would make every later merge of its doc fail. Merged output is checked again.
#[derive(Clone, Copy, Debug, Default)]
pub struct YjsCodec;

impl Codec for YjsCodec {
    fn check(&self, update: &[u8]) -> bool {
        if !yjs::is_valid_update(update) || Update::decode_v1(update).is_err() {
            return false;
        }
        // Round-trip it through yrs once: an update yrs would re-encode into something Yjs
        // can't read would make every later merge of its doc fail.
        yrs::merge_updates_v1([update, &self.empty()])
            .is_ok_and(|merged| yjs::is_valid_update(&merged))
    }

    fn merge(&self, updates: &[&[u8]]) -> Option<Vec<u8>> {
        match updates {
            [one] => Some(one.to_vec()),
            _ => {
                let merged = yrs::merge_updates_v1(updates).ok()?;
                // yrs has re-encoded content in ways Yjs can't read (see `yjs`): what goes out
                // passes the same check as what comes in, or the hub reports an error instead.
                yjs::is_valid_update(&merged).then_some(merged)
            }
        }
    }

    fn empty(&self) -> Vec<u8> {
        // `Y.encodeStateAsUpdate(new Y.Doc())`: no structs, no deletes.
        vec![0, 0]
    }
}

/// Sealed (E2E) updates, for a server that can't read them: each must parse as a sealed update
/// or a bundle of them; merging bundles them (oldest first). Signatures are checked by the
/// host's [`crate::DocPolicy`], which knows the workspace and doc they're bound to.
#[derive(Clone, Copy, Debug, Default)]
pub struct SealedCodec;

impl Codec for SealedCodec {
    fn check(&self, bytes: &[u8]) -> bool {
        update::unbundle(bytes).is_ok()
    }

    fn merge(&self, updates: &[&[u8]]) -> Option<Vec<u8>> {
        update::bundle(updates.iter().copied()).ok()
    }

    fn empty(&self) -> Vec<u8> {
        update::bundle([]).unwrap_or_else(|_| vec![update::BUNDLE, 0, 0, 0, 0])
    }
}
