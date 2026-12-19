//! The update log a hub serves: a gapless `seq` per workspace, oldest first.

use crate::Codec;
use std::collections::HashMap;
use std::fmt;
use std::sync::{Arc, Mutex};

/// A row of a workspace's log.
#[derive(Clone, PartialEq, Eq)]
pub struct LoggedRow {
    pub seq: u64,
    pub doc_id: String,
    pub data: Vec<u8>,
    /// The device that pushed it (`None`: compacted, or made without one).
    pub device_id: Option<String>,
}

impl fmt::Debug for LoggedRow {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("LoggedRow")
            .field("seq", &self.seq)
            .field("doc_id", &self.doc_id)
            .field("data", &format_args!("<{} bytes>", self.data.len()))
            .field("device_id", &self.device_id)
            .finish()
    }
}

/// A row to append.
#[derive(Clone, PartialEq, Eq)]
pub struct NewRow {
    pub doc_id: String,
    pub data: Vec<u8>,
    pub device_id: Option<String>,
    /// Who made it (`None`: the host itself).
    pub user_id: Option<String>,
}

impl fmt::Debug for NewRow {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("NewRow")
            .field("doc_id", &self.doc_id)
            .field("data", &format_args!("<{} bytes>", self.data.len()))
            .field("device_id", &self.device_id)
            .finish()
    }
}

/// A store failure (not the client's fault).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct StoreError(pub String);

impl fmt::Display for StoreError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.0)
    }
}

impl std::error::Error for StoreError {}

/// The logs, per workspace. Calls are blocking; the hub makes them off the async threads.
pub trait LogStore: Send + Sync + 'static {
    /// Appends in order, returning each row's seq (consecutive, after the current latest).
    fn append(&self, workspace: &str, rows: &[NewRow]) -> Result<Vec<u64>, StoreError>;
    /// Rows after `cursor`, oldest first, at most `limit`.
    fn since(
        &self,
        workspace: &str,
        cursor: u64,
        limit: usize,
    ) -> Result<Vec<LoggedRow>, StoreError>;
    /// The newest seq (0 for an empty log).
    fn latest(&self, workspace: &str) -> Result<u64, StoreError>;
    /// One update standing for all of a doc's rows, or `None` if it has none.
    fn doc_state(&self, workspace: &str, doc: &str) -> Result<Option<Vec<u8>>, StoreError>;
}

/// A log in memory (tests, and the blind server stub).
pub struct MemoryLogStore {
    codec: Arc<dyn Codec>,
    logs: Mutex<HashMap<String, Vec<LoggedRow>>>,
}

impl fmt::Debug for MemoryLogStore {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("MemoryLogStore").finish_non_exhaustive()
    }
}

fn poisoned<T>(_: T) -> StoreError {
    StoreError("store lock poisoned".into())
}

impl MemoryLogStore {
    pub fn new(codec: Arc<dyn Codec>) -> Self {
        MemoryLogStore {
            codec,
            logs: Mutex::new(HashMap::new()),
        }
    }

    /// Replaces a doc's rows with one merged row at the end (what a compaction does).
    pub fn compact_doc(&self, workspace: &str, doc: &str) -> Result<(), StoreError> {
        let state = self.doc_state(workspace, doc)?;
        let mut logs = self.logs.lock().map_err(poisoned)?;
        let log = logs.entry(workspace.to_owned()).or_default();
        let next = log.last().map_or(0, |r| r.seq).saturating_add(1);
        log.retain(|r| r.doc_id != doc);
        if let Some(data) = state {
            log.push(LoggedRow {
                seq: next,
                doc_id: doc.to_owned(),
                data,
                device_id: None,
            });
        }
        Ok(())
    }

    /// Every row of a workspace (for tests: what the server holds).
    pub fn rows(&self, workspace: &str) -> Result<Vec<LoggedRow>, StoreError> {
        let logs = self.logs.lock().map_err(poisoned)?;
        Ok(logs.get(workspace).cloned().unwrap_or_default())
    }
}

impl LogStore for MemoryLogStore {
    fn append(&self, workspace: &str, rows: &[NewRow]) -> Result<Vec<u64>, StoreError> {
        let mut logs = self.logs.lock().map_err(poisoned)?;
        let log = logs.entry(workspace.to_owned()).or_default();
        let mut seq = log.last().map_or(0, |r| r.seq);
        let mut seqs = Vec::with_capacity(rows.len());
        for row in rows {
            seq = seq.saturating_add(1);
            log.push(LoggedRow {
                seq,
                doc_id: row.doc_id.clone(),
                data: row.data.clone(),
                device_id: row.device_id.clone(),
            });
            seqs.push(seq);
        }
        Ok(seqs)
    }

    fn since(
        &self,
        workspace: &str,
        cursor: u64,
        limit: usize,
    ) -> Result<Vec<LoggedRow>, StoreError> {
        let logs = self.logs.lock().map_err(poisoned)?;
        Ok(logs
            .get(workspace)
            .map(|log| {
                log.iter()
                    .filter(|r| r.seq > cursor)
                    .take(limit)
                    .cloned()
                    .collect()
            })
            .unwrap_or_default())
    }

    fn latest(&self, workspace: &str) -> Result<u64, StoreError> {
        let logs = self.logs.lock().map_err(poisoned)?;
        Ok(logs
            .get(workspace)
            .and_then(|l| l.last())
            .map_or(0, |r| r.seq))
    }

    fn doc_state(&self, workspace: &str, doc: &str) -> Result<Option<Vec<u8>>, StoreError> {
        let logs = self.logs.lock().map_err(poisoned)?;
        let Some(log) = logs.get(workspace) else {
            return Ok(None);
        };
        let parts: Vec<&[u8]> = log
            .iter()
            .filter(|r| r.doc_id == doc)
            .map(|r| r.data.as_slice())
            .collect();
        if parts.is_empty() {
            return Ok(None);
        }
        self.codec
            .merge(&parts)
            .map(Some)
            .ok_or_else(|| StoreError(format!("can't merge doc {doc}")))
    }
}
