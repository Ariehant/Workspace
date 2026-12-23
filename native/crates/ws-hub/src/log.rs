//! The hub's [`LogStore`]: the encrypted store behind one lock.

use std::fmt;
use std::sync::{Arc, Mutex, MutexGuard};

use ws_store::{FROM_SERVER, NewHubRow, Store};
use ws_sync::{Codec, DocPolicy, LogStore, LoggedRow, NewRow, StoreError};

/// Docs with at least this many rows are merged into one when the hub closes.
pub const COMPACT_MIN_ROWS: u64 = 50;

/// The store, shared by the sync hub, the HTTP handlers and the policy.
pub struct StoreLog {
    store: Mutex<Store>,
    codec: Arc<dyn Codec>,
}

impl fmt::Debug for StoreLog {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("StoreLog").finish_non_exhaustive()
    }
}

fn err(e: impl fmt::Display) -> StoreError {
    StoreError(e.to_string())
}

impl StoreLog {
    pub fn new(store: Store, codec: Arc<dyn Codec>) -> Self {
        StoreLog {
            store: Mutex::new(store),
            codec,
        }
    }

    /// The store, for one short piece of work (never across an `.await`).
    pub fn lock(&self) -> Result<MutexGuard<'_, Store>, StoreError> {
        self.store
            .lock()
            .map_err(|_| StoreError("store lock poisoned".into()))
    }

    fn merge(&self, doc: &str, rows: &[Vec<u8>]) -> Result<Option<Vec<u8>>, StoreError> {
        match rows {
            [] => Ok(None),
            [one] => Ok(Some(one.clone())),
            many => {
                let parts: Vec<&[u8]> = many.iter().map(Vec::as_slice).collect();
                self.codec
                    .merge(&parts)
                    .map(Some)
                    .ok_or_else(|| StoreError(format!("can't merge doc {doc}")))
            }
        }
    }

    /// Merges each doc with many rows into one row under a new seq (as the server compacts).
    /// Tell the sync hub after (`SyncHub::notify`). Returns how many docs were merged.
    pub fn compact(&self, workspace: &str, min_rows: u64) -> Result<usize, StoreError> {
        let docs = {
            let store = self.lock()?;
            store.hub_compactable(workspace, min_rows).map_err(err)?
        };
        let mut merged = 0usize;
        for doc in &docs {
            let mut store = self.lock()?;
            let synced = store.hub_upstream(workspace).map_err(err)?.server.is_some();
            let rows = store.hub_doc_rows(workspace, doc).map_err(err)?;
            // Under the lock: no row can come in between the read and the replace.
            let Some(state) = self.merge(doc, &rows)? else {
                continue;
            };
            store
                .hub_replace_doc(workspace, doc, &state, synced.then_some(FROM_SERVER))
                .map_err(err)?;
            merged = merged.saturating_add(1);
        }
        Ok(merged)
    }
}

impl LogStore for StoreLog {
    fn append(&self, workspace: &str, rows: &[NewRow]) -> Result<Vec<u64>, StoreError> {
        let new: Vec<NewHubRow<'_>> = rows
            .iter()
            .map(|r| NewHubRow {
                doc_id: &r.doc_id,
                data: &r.data,
                device_id: r.device_id.as_deref(),
            })
            .collect();
        self.lock()?.hub_append(workspace, &new).map_err(err)
    }

    fn since(
        &self,
        workspace: &str,
        cursor: u64,
        limit: usize,
    ) -> Result<Vec<LoggedRow>, StoreError> {
        Ok(self
            .lock()?
            .hub_since(workspace, cursor, limit)
            .map_err(err)?
            .into_iter()
            .map(|r| LoggedRow {
                seq: r.seq,
                doc_id: r.doc_id,
                data: r.data,
                device_id: r.device_id,
            })
            .collect())
    }

    fn latest(&self, workspace: &str) -> Result<u64, StoreError> {
        self.lock()?.hub_latest(workspace).map_err(err)
    }

    fn doc_state(&self, workspace: &str, doc: &str) -> Result<Option<Vec<u8>>, StoreError> {
        let rows = self.lock()?.hub_doc_rows(workspace, doc).map_err(err)?;
        self.merge(doc, &rows)
    }
}

/// The person on this computer may read and write every doc. The scope an app names for a
/// new doc is kept: the server needs it to place the doc on the next sync.
pub(crate) struct LocalPolicy {
    pub log: Arc<StoreLog>,
    pub workspace: String,
}

impl DocPolicy for LocalPolicy {
    fn can_read(&self, _doc: &str) -> bool {
        true
    }

    fn can_write(&self, doc: &str, scope: Option<&str>) -> bool {
        if let Some(scope) = scope {
            // Best effort, as on main: a failure here mustn't refuse the person's own edit.
            if let Ok(store) = self.log.lock() {
                let _ = store.hub_set_doc_scope(&self.workspace, doc, scope);
            }
        }
        true
    }
}
