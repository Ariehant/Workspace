//! What a blind server checks before it stores a sealed update: framing, the author's
//! signature for this workspace and doc, and that the author is a device allowed to write
//! that doc in the scope's current epoch. It never needs a scope key.
//!
//! The epoch check is what locks a removed member out: after a removal the scope moves to a
//! new epoch whose key the removed devices never get, and the server refuses updates sealed
//! under an older epoch, so they can't keep writing with the key they still hold.

use std::fmt;
use std::sync::Arc;

use ws_crypto::update::{self, Header};

use crate::DocPolicy;

/// Who may write what (the server's membership records).
pub trait Membership: Send + Sync {
    /// May the device with this Ed25519 key write `doc`, sealed for this scope and epoch?
    /// Implementations should also check the doc belongs to that scope, and that the epoch
    /// is the scope's current one.
    fn may_write(&self, workspace: &str, doc: &str, header: &Header) -> bool;
}

/// A [`DocPolicy`] for a blind server: everyone connected may read; every pushed update must
/// pass [`check_sealed`].
pub struct BlindPolicy {
    workspace: String,
    members: Arc<dyn Membership>,
}

impl fmt::Debug for BlindPolicy {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("BlindPolicy")
            .field("workspace", &self.workspace)
            .finish_non_exhaustive()
    }
}

impl BlindPolicy {
    pub fn new(workspace: impl Into<String>, members: Arc<dyn Membership>) -> Self {
        BlindPolicy {
            workspace: workspace.into(),
            members,
        }
    }
}

/// Every sealed update in `bytes` (one, or a bundle) is signed by its author for this
/// workspace and doc, and that author may write it.
pub fn check_sealed(members: &dyn Membership, workspace: &str, doc: &str, bytes: &[u8]) -> bool {
    let Ok(parts) = update::unbundle(bytes) else {
        return false;
    };
    !parts.is_empty()
        && parts.iter().all(|part| {
            update::verify(workspace, doc, part)
                .is_ok_and(|header| members.may_write(workspace, doc, &header))
        })
}

impl DocPolicy for BlindPolicy {
    fn can_read(&self, _doc: &str) -> bool {
        true
    }

    fn can_write(&self, _doc: &str, _scope: Option<&str>) -> bool {
        true
    }

    fn check_update(&self, doc: &str, update: &[u8], _earlier: &[&[u8]]) -> bool {
        check_sealed(&*self.members, &self.workspace, doc, update)
    }
}
