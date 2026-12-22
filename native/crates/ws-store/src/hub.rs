//! The local hub's logs: per workspace, a gapless `seq` (as the server keeps it), the scope an
//! app named for each new doc, where the workspace syncs upstream, and its attachments.
//!
//! The same tables as main's `packages/hub` store, in the encrypted database. The store
//! doesn't know Yjs (or sealed updates): merging a doc's rows is the caller's job, and
//! [`Store::hub_replace_doc`] writes the result.

use rusqlite::{OptionalExtension, params};

use crate::{Error, FileInfo, Result, SealedFile, Store, now};

/// The device the server's rows are stored as: never sent back up.
pub const FROM_SERVER: &str = "server";

/// A workspace on the hub.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct HubWorkspace {
    pub id: String,
    pub name: String,
    pub latest: u64,
}

/// A row of a workspace's log.
#[derive(Clone, PartialEq, Eq)]
pub struct HubRow {
    pub seq: u64,
    pub doc_id: String,
    pub data: Vec<u8>,
    pub device_id: Option<String>,
}

impl core::fmt::Debug for HubRow {
    fn fmt(&self, f: &mut core::fmt::Formatter<'_>) -> core::fmt::Result {
        f.debug_struct("HubRow")
            .field("seq", &self.seq)
            .field("doc_id", &self.doc_id)
            .field("data", &format_args!("<{} bytes>", self.data.len()))
            .field("device_id", &self.device_id)
            .finish()
    }
}

/// A row to append.
#[derive(Clone, Copy, Debug)]
pub struct NewHubRow<'a> {
    pub doc_id: &'a str,
    pub data: &'a [u8],
    pub device_id: Option<&'a str>,
}

/// Where a workspace syncs upstream, and how far.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct UpstreamState {
    /// The server's address (its token is never stored).
    pub server: Option<String>,
    /// The server's log, read up to here.
    pub cursor: u64,
    /// This log, sent up to here.
    pub pushed_seq: u64,
    pub last_synced_at: Option<i64>,
    /// The server's `access` scopes, as JSON.
    pub scopes: Option<String>,
}

/// An attachment of a hub workspace.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct HubFile {
    pub info: FileInfo,
    pub uploaded: bool,
}

fn to_u64(v: i64) -> u64 {
    u64::try_from(v).unwrap_or(0)
}

fn to_i64(v: u64) -> Result<i64> {
    i64::try_from(v).map_err(|_| Error::Invalid("number too large"))
}

/// The store's own id for a hub attachment (`files.id`).
fn file_key(workspace: &str, id: &str) -> String {
    format!("hub/{workspace}/{id}")
}

fn row(r: &rusqlite::Row<'_>) -> rusqlite::Result<HubRow> {
    Ok(HubRow {
        seq: to_u64(r.get(0)?),
        doc_id: r.get(1)?,
        data: r.get(2)?,
        device_id: r.get(3)?,
    })
}

impl Store {
    /// Adds a workspace (or renames it: an empty name keeps the old one). True if it's new.
    pub fn hub_ensure_workspace(&self, id: &str, name: &str) -> Result<bool> {
        let known = self.hub_has_workspace(id)?;
        self.db.execute(
            "INSERT INTO hub_workspaces (id, name, created_at) VALUES (?1, ?2, ?3)
             ON CONFLICT (id) DO UPDATE
               SET name = CASE WHEN excluded.name = '' THEN name ELSE excluded.name END",
            params![id, name, now()],
        )?;
        Ok(!known)
    }

    pub fn hub_has_workspace(&self, id: &str) -> Result<bool> {
        Ok(self
            .db
            .query_row("SELECT 1 FROM hub_workspaces WHERE id = ?1", [id], |_| {
                Ok(())
            })
            .optional()?
            .is_some())
    }

    pub fn hub_workspaces(&self) -> Result<Vec<HubWorkspace>> {
        let mut q = self
            .db
            .prepare("SELECT id, name, last_seq FROM hub_workspaces ORDER BY created_at, rowid")?;
        let rows = q.query_map([], |r| {
            Ok(HubWorkspace {
                id: r.get(0)?,
                name: r.get(1)?,
                latest: to_u64(r.get(2)?),
            })
        })?;
        Ok(rows.collect::<rusqlite::Result<_>>()?)
    }

    /// Appends in order, in one transaction; returns each row's seq.
    pub fn hub_append(&mut self, workspace: &str, rows: &[NewHubRow<'_>]) -> Result<Vec<u64>> {
        if rows.is_empty() {
            return Ok(Vec::new());
        }
        let tx = self.db.transaction()?;
        let mut seq: u64 = tx
            .query_row(
                "SELECT last_seq FROM hub_workspaces WHERE id = ?1",
                [workspace],
                |r| r.get::<_, i64>(0),
            )
            .optional()?
            .map(to_u64)
            .ok_or(Error::NotFound)?;
        let mut seqs = Vec::with_capacity(rows.len());
        {
            let mut insert = tx.prepare(
                "INSERT INTO hub_updates (workspace_id, seq, doc_id, data, device_id)
                 VALUES (?1, ?2, ?3, ?4, ?5)",
            )?;
            for r in rows {
                seq = seq.checked_add(1).ok_or(Error::Invalid("log too long"))?;
                insert.execute(params![
                    workspace,
                    to_i64(seq)?,
                    r.doc_id,
                    r.data,
                    r.device_id
                ])?;
                seqs.push(seq);
            }
        }
        tx.execute(
            "UPDATE hub_workspaces SET last_seq = ?1 WHERE id = ?2",
            params![to_i64(seq)?, workspace],
        )?;
        tx.commit()?;
        Ok(seqs)
    }

    /// Rows after `cursor`, oldest first, at most `limit`.
    pub fn hub_since(&self, workspace: &str, cursor: u64, limit: usize) -> Result<Vec<HubRow>> {
        let mut q = self.db.prepare_cached(
            "SELECT seq, doc_id, data, device_id FROM hub_updates
             WHERE workspace_id = ?1 AND seq > ?2 ORDER BY seq LIMIT ?3",
        )?;
        let limit = i64::try_from(limit).unwrap_or(i64::MAX);
        let rows = q.query_map(params![workspace, to_i64(cursor)?, limit], row)?;
        Ok(rows.collect::<rusqlite::Result<_>>()?)
    }

    /// The newest seq (0 for an empty or unknown workspace).
    pub fn hub_latest(&self, workspace: &str) -> Result<u64> {
        Ok(self
            .db
            .query_row(
                "SELECT last_seq FROM hub_workspaces WHERE id = ?1",
                [workspace],
                |r| r.get::<_, i64>(0),
            )
            .optional()?
            .map_or(0, to_u64))
    }

    /// Every row of a doc, oldest first (to merge).
    pub fn hub_doc_rows(&self, workspace: &str, doc: &str) -> Result<Vec<Vec<u8>>> {
        let mut q = self.db.prepare_cached(
            "SELECT data FROM hub_updates WHERE workspace_id = ?1 AND doc_id = ?2 ORDER BY seq",
        )?;
        let rows = q.query_map(params![workspace, doc], |r| r.get(0))?;
        Ok(rows.collect::<rusqlite::Result<_>>()?)
    }

    /// Docs worth compacting: at least `min_rows` rows. In a workspace that syncs upstream,
    /// only docs whose rows the server has all of.
    pub fn hub_compactable(&self, workspace: &str, min_rows: u64) -> Result<Vec<String>> {
        let up = self.hub_upstream(workspace)?;
        let mut q = self.db.prepare(
            "SELECT doc_id FROM hub_updates WHERE workspace_id = ?1
             GROUP BY doc_id HAVING count(*) >= ?2
               AND (?3 = 0 OR sum(seq > ?4 AND (device_id IS NULL OR device_id <> ?5)) = 0)
             ORDER BY doc_id",
        )?;
        let rows = q.query_map(
            params![
                workspace,
                to_i64(min_rows)?,
                i64::from(up.server.is_some()),
                to_i64(up.pushed_seq)?,
                FROM_SERVER
            ],
            |r| r.get(0),
        )?;
        Ok(rows.collect::<rusqlite::Result<_>>()?)
    }

    /// Replaces a doc's rows with one row, under a new seq (compaction, or the server's copy
    /// of a doc it refused changes to). Returns the new seq.
    pub fn hub_replace_doc(
        &mut self,
        workspace: &str,
        doc: &str,
        state: &[u8],
        device_id: Option<&str>,
    ) -> Result<u64> {
        let tx = self.db.transaction()?;
        let last: i64 = tx
            .query_row(
                "SELECT last_seq FROM hub_workspaces WHERE id = ?1",
                [workspace],
                |r| r.get(0),
            )
            .optional()?
            .ok_or(Error::NotFound)?;
        let seq = to_u64(last)
            .checked_add(1)
            .ok_or(Error::Invalid("log too long"))?;
        tx.execute(
            "DELETE FROM hub_updates WHERE workspace_id = ?1 AND doc_id = ?2",
            params![workspace, doc],
        )?;
        tx.execute(
            "INSERT INTO hub_updates (workspace_id, seq, doc_id, data, device_id)
             VALUES (?1, ?2, ?3, ?4, ?5)",
            params![workspace, to_i64(seq)?, doc, state, device_id],
        )?;
        tx.execute(
            "UPDATE hub_workspaces SET last_seq = ?1 WHERE id = ?2",
            params![to_i64(seq)?, workspace],
        )?;
        tx.commit()?;
        Ok(seq)
    }

    /// Forgets docs (the server took them away).
    pub fn hub_drop_docs(&mut self, workspace: &str, docs: &[&str]) -> Result<()> {
        let tx = self.db.transaction()?;
        {
            let mut drop =
                tx.prepare("DELETE FROM hub_updates WHERE workspace_id = ?1 AND doc_id = ?2")?;
            for doc in docs {
                drop.execute(params![workspace, doc])?;
            }
        }
        tx.commit()?;
        Ok(())
    }

    // --- Upstream ------------------------------------------------------------------------

    pub fn hub_upstream(&self, workspace: &str) -> Result<UpstreamState> {
        Ok(self
            .db
            .query_row(
                "SELECT upstream, upstream_cursor, pushed_seq, last_synced_at, scopes
                 FROM hub_workspaces WHERE id = ?1",
                [workspace],
                |r| {
                    Ok(UpstreamState {
                        server: r.get(0)?,
                        cursor: to_u64(r.get(1)?),
                        pushed_seq: to_u64(r.get(2)?),
                        last_synced_at: r.get(3)?,
                        scopes: r.get(4)?,
                    })
                },
            )
            .optional()?
            .unwrap_or_default())
    }

    /// Syncs with `server` from now on (another server than before: start over there, with
    /// nothing sent and no attachment uploaded).
    pub fn hub_set_upstream(&mut self, workspace: &str, server: Option<&str>) -> Result<()> {
        if self.hub_upstream(workspace)?.server.as_deref() == server {
            return Ok(());
        }
        let tx = self.db.transaction()?;
        tx.execute(
            "UPDATE hub_workspaces SET upstream = ?1, upstream_cursor = 0, pushed_seq = 0,
               last_synced_at = NULL, scopes = NULL WHERE id = ?2",
            params![server, workspace],
        )?;
        tx.execute(
            "UPDATE hub_files SET uploaded = 0 WHERE workspace_id = ?1",
            [workspace],
        )?;
        tx.commit()?;
        Ok(())
    }

    pub fn hub_set_upstream_cursor(&self, workspace: &str, cursor: u64) -> Result<()> {
        self.db.execute(
            "UPDATE hub_workspaces SET upstream_cursor = ?1 WHERE id = ?2",
            params![to_i64(cursor)?, workspace],
        )?;
        Ok(())
    }

    /// Rows up to `seq` reached the server.
    pub fn hub_set_pushed(&self, workspace: &str, seq: u64) -> Result<()> {
        self.db.execute(
            "UPDATE hub_workspaces SET pushed_seq = max(pushed_seq, ?1) WHERE id = ?2",
            params![to_i64(seq)?, workspace],
        )?;
        Ok(())
    }

    pub fn hub_set_synced(&self, workspace: &str, at: i64) -> Result<()> {
        self.db.execute(
            "UPDATE hub_workspaces SET last_synced_at = ?1 WHERE id = ?2",
            params![at, workspace],
        )?;
        Ok(())
    }

    pub fn hub_set_scopes(&self, workspace: &str, scopes_json: &str) -> Result<()> {
        self.db.execute(
            "UPDATE hub_workspaces SET scopes = ?1 WHERE id = ?2",
            params![scopes_json, workspace],
        )?;
        Ok(())
    }

    /// Rows made here that the server doesn't have yet, oldest first.
    pub fn hub_unsent(&self, workspace: &str, limit: usize) -> Result<Vec<HubRow>> {
        let pushed = self.hub_upstream(workspace)?.pushed_seq;
        let mut q = self.db.prepare_cached(
            "SELECT seq, doc_id, data, device_id FROM hub_updates
             WHERE workspace_id = ?1 AND seq > ?2 AND (device_id IS NULL OR device_id <> ?3)
             ORDER BY seq LIMIT ?4",
        )?;
        let limit = i64::try_from(limit).unwrap_or(i64::MAX);
        let rows = q.query_map(params![workspace, to_i64(pushed)?, FROM_SERVER, limit], row)?;
        Ok(rows.collect::<rusqlite::Result<_>>()?)
    }

    // --- Doc scopes ----------------------------------------------------------------------

    /// The scope an app named for a new doc (the first one named is kept).
    pub fn hub_set_doc_scope(&self, workspace: &str, doc: &str, scope: &str) -> Result<()> {
        self.db.execute(
            "INSERT INTO hub_doc_scopes (workspace_id, doc_id, scope) VALUES (?1, ?2, ?3)
             ON CONFLICT (workspace_id, doc_id) DO NOTHING",
            params![workspace, doc, scope],
        )?;
        Ok(())
    }

    pub fn hub_doc_scope(&self, workspace: &str, doc: &str) -> Result<Option<String>> {
        Ok(self
            .db
            .query_row(
                "SELECT scope FROM hub_doc_scopes WHERE workspace_id = ?1 AND doc_id = ?2",
                params![workspace, doc],
                |r| r.get(0),
            )
            .optional()?)
    }

    // --- Attachments ---------------------------------------------------------------------

    pub fn hub_file(&self, workspace: &str, id: &str) -> Result<Option<HubFile>> {
        let uploaded: Option<bool> = self
            .db
            .query_row(
                "SELECT uploaded FROM hub_files WHERE workspace_id = ?1 AND id = ?2",
                params![workspace, id],
                |r| r.get(0),
            )
            .optional()?;
        let Some(uploaded) = uploaded else {
            return Ok(None);
        };
        let mut info = self
            .file_info(&file_key(workspace, id))?
            .ok_or(Error::Corrupt)?;
        info.id = id.to_owned();
        Ok(Some(HubFile { info, uploaded }))
    }

    /// Records an attachment sealed with [`crate::seal_file`], replacing one with the same id.
    pub fn hub_add_file(
        &mut self,
        workspace: &str,
        id: &str,
        name: &str,
        mime: &str,
        sealed: SealedFile,
        uploaded: bool,
    ) -> Result<FileInfo> {
        if !self.hub_has_workspace(workspace)? {
            return Err(Error::NotFound);
        }
        let key = file_key(workspace, id);
        // Replace in one transaction; the old bytes go from disk only once it's committed.
        let old = self.open_file(&key).map(Some).or_else(|e| match e {
            Error::NotFound => Ok(None),
            e => Err(e),
        })?;
        self.db.execute_batch("BEGIN IMMEDIATE")?;
        let done = (|| -> Result<FileInfo> {
            self.db.execute(
                "DELETE FROM hub_files WHERE workspace_id = ?1 AND id = ?2",
                params![workspace, id],
            )?;
            self.db.execute("DELETE FROM files WHERE id = ?1", [&key])?;
            let mut info = self.add_sealed_file(&key, name, mime, sealed)?;
            self.db.execute(
                "INSERT INTO hub_files (workspace_id, id, file_id, uploaded, added_at)
                 VALUES (?1, ?2, ?3, ?4, ?5)",
                params![workspace, id, key, uploaded, now()],
            )?;
            info.id = id.to_owned();
            Ok(info)
        })();
        match done {
            Ok(info) => {
                self.db.execute_batch("COMMIT")?;
                if let Some(old) = old {
                    old.remove();
                }
                Ok(info)
            }
            Err(e) => {
                let _ = self.db.execute_batch("ROLLBACK");
                Err(e)
            }
        }
    }

    /// A hub attachment, ready to decrypt.
    pub fn hub_open_file(&self, workspace: &str, id: &str) -> Result<crate::OpenFile> {
        self.open_file(&file_key(workspace, id))
    }

    /// Attachments the server may not have yet, oldest first.
    pub fn hub_files_to_upload(&self, workspace: &str) -> Result<Vec<String>> {
        let mut q = self.db.prepare(
            "SELECT id FROM hub_files WHERE workspace_id = ?1 AND uploaded = 0
             ORDER BY added_at, id",
        )?;
        let rows = q.query_map([workspace], |r| r.get(0))?;
        Ok(rows.collect::<rusqlite::Result<_>>()?)
    }

    pub fn hub_mark_uploaded(&self, workspace: &str, id: &str) -> Result<()> {
        self.db.execute(
            "UPDATE hub_files SET uploaded = 1 WHERE workspace_id = ?1 AND id = ?2",
            params![workspace, id],
        )?;
        Ok(())
    }
}
