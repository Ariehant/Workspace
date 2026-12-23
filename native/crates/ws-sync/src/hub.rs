//! The hub: connections, the per-workspace ring of recent rows, and appends.
//!
//! A port of main's `packages/sync/src/hub.ts`. Each connection is one task that handles its
//! client's messages in order and "pumps" the log to it: from a ring of recent appends when it
//! can, from the store otherwise, waiting while the socket's buffer is full and closing it if
//! it stays full. Appends only poke the pumps, so a slow socket never holds up the others,
//! and every socket receives the log in order, without gaps.

use crate::codec::Codec;
use crate::store::{LogStore, LoggedRow, NewRow, StoreError};
use std::collections::{HashMap, HashSet, VecDeque};
use std::fmt;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tokio::sync::{Notify, mpsc};
use ws_proto::{
    AccessScope, AckItem, ClientMessage, DocUpdate, PROTOCOL_VERSION, ServerMessage, SyncMode,
    close_code, decode_client, encode_server,
};

/// One client socket, as the hub sees it.
pub trait Peer: Send + Sync + 'static {
    fn send(&self, data: Vec<u8>);
    /// Bytes queued on the socket but not yet sent.
    fn buffered(&self) -> usize;
    fn close(&self, code: u16, reason: &str);
}

/// What one connection may read and write. Without one, everything is allowed.
pub trait DocPolicy: Send + Sync {
    /// Called for every row sent: keep it fast.
    fn can_read(&self, doc: &str) -> bool;
    /// `scope`: where the client asks to place a doc the host hasn't seen.
    fn can_write(&self, doc: &str, scope: Option<&str>) -> bool;
    /// Is this update's content allowed? `earlier`: updates to the same doc accepted earlier in
    /// the same push.
    fn check_update(&self, _doc: &str, _update: &[u8], _earlier: &[&[u8]]) -> bool {
        true
    }
}

/// What changed while a replica was away (see [`Access::reconcile`]).
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Changes {
    pub gained: Vec<String>,
    pub lost: Vec<String>,
    pub lost_scopes: Vec<String>,
}

/// For a replica connecting: the docs to take away and to send whole, given the scopes it says
/// it holds and its cursor.
pub trait Reconcile: Send + Sync {
    fn reconcile(&self, known: &[String], cursor: u64) -> Result<Changes, StoreError>;
}

/// Who is connected and what they may do.
#[derive(Clone, Default)]
pub struct Access {
    pub user_id: Option<String>,
    pub user_name: Option<String>,
    pub policy: Option<Arc<dyn DocPolicy>>,
    /// Their scopes and roles, sent after hello.
    pub scopes: Option<Vec<AccessScope>>,
    pub reconcile: Option<Arc<dyn Reconcile>>,
}

impl fmt::Debug for Access {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("Access")
            .field("user_id", &self.user_id)
            .field("policy", &self.policy.is_some())
            .field("scopes", &self.scopes.as_ref().map(Vec::len))
            .finish_non_exhaustive()
    }
}

/// A change of a connection's access.
#[derive(Clone)]
pub struct AccessChange {
    pub policy: Arc<dyn DocPolicy>,
    pub scopes: Vec<AccessScope>,
    /// Docs it can now read (sent to replicas as `backfill`).
    pub gained: Vec<String>,
    /// Docs it can't read any more (sent as `revoke`).
    pub lost: Vec<String>,
    pub lost_scopes: Vec<String>,
    /// Replaces [`Access::reconcile`].
    pub reconcile: Option<Arc<dyn Reconcile>>,
}

impl fmt::Debug for AccessChange {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("AccessChange")
            .field("gained", &self.gained.len())
            .field("lost", &self.lost.len())
            .finish_non_exhaustive()
    }
}

type Hook = Arc<dyn Fn(&str) + Send + Sync>;

/// Limits and hooks (the defaults are main's).
#[derive(Clone)]
pub struct Options {
    /// Log rows read per step of a catch-up.
    pub batch_rows: usize,
    /// An `updates` message is sent once it holds about this many bytes.
    pub batch_bytes: usize,
    /// Stop sending to a socket while this much is queued on it...
    pub max_buffered: usize,
    /// ...and close it if it stays that full for this long.
    pub slow_timeout: Duration,
    /// Recent appends kept in memory per workspace.
    pub ring_size: usize,
    /// Most docs a partial client may have open (and watch).
    pub max_open_docs: usize,
    /// Called after rows were appended to a workspace's log.
    pub on_append: Option<Hook>,
    /// Errors that aren't the client's fault, for logging.
    pub on_error: Option<Hook>,
}

impl Default for Options {
    fn default() -> Self {
        Options {
            batch_rows: 500,
            batch_bytes: 4 * 1024 * 1024,
            max_buffered: 8 * 1024 * 1024,
            slow_timeout: Duration::from_secs(60),
            ring_size: 2000,
            max_open_docs: 2000,
            on_append: None,
            on_error: None,
        }
    }
}

impl fmt::Debug for Options {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("Options")
            .field("batch_rows", &self.batch_rows)
            .field("batch_bytes", &self.batch_bytes)
            .field("max_buffered", &self.max_buffered)
            .field("slow_timeout", &self.slow_timeout)
            .finish_non_exhaustive()
    }
}

/// Client messages queued per connection before the socket's reader waits (TCP pushes back).
const RECEIVE_QUEUE: usize = 8;
const ROOM_POLL: Duration = Duration::from_millis(25);

enum Control {
    Reauthorize(AccessChange),
    ResetDoc(String),
    Notify(String),
    Close(u16, String),
    SocketClosed,
}

/// Wakes a connection's pump without queueing anything.
#[derive(Default)]
struct Poke {
    flag: AtomicBool,
    notify: Notify,
}

impl Poke {
    fn poke(&self) {
        self.flag.store(true, Ordering::Release);
        self.notify.notify_one();
    }
    fn take(&self) -> bool {
        self.flag.swap(false, Ordering::AcqRel)
    }
}

struct ConnRef {
    control: mpsc::UnboundedSender<Control>,
    poke: Arc<Poke>,
    user_id: Option<String>,
}

#[derive(Default)]
struct WorkspaceState {
    connections: HashMap<u64, ConnRef>,
    /// Recent appends in seq order (possibly with gaps, if something else appended).
    recent: VecDeque<Arc<LoggedRow>>,
}

struct Workspace {
    id: String,
    state: Mutex<WorkspaceState>,
    /// Appends from this hub, one at a time, so `recent` stays in seq order.
    appending: tokio::sync::Mutex<()>,
}

impl Workspace {
    fn poke_all(&self) {
        if let Ok(state) = self.state.lock() {
            for c in state.connections.values() {
                c.poke.poke();
            }
        }
    }
}

struct Inner<S> {
    store: Arc<S>,
    codec: Arc<dyn Codec>,
    options: Options,
    workspaces: Mutex<HashMap<String, Arc<Workspace>>>,
    next_id: AtomicU64,
}

/// The server side of sync over a [`LogStore`]. Cheap to clone.
pub struct SyncHub<S> {
    inner: Arc<Inner<S>>,
}

impl<S> Clone for SyncHub<S> {
    fn clone(&self) -> Self {
        SyncHub {
            inner: Arc::clone(&self.inner),
        }
    }
}

impl<S> fmt::Debug for SyncHub<S> {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("SyncHub")
            .field("options", &self.inner.options)
            .finish_non_exhaustive()
    }
}

/// The hub's handle on one connection: feed it the socket's messages.
#[derive(Debug, Clone)]
pub struct Connection {
    data: mpsc::Sender<Vec<u8>>,
    control: mpsc::UnboundedSender<Control>,
}

impl fmt::Debug for Control {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(match self {
            Control::Reauthorize(_) => "Reauthorize",
            Control::ResetDoc(_) => "ResetDoc",
            Control::Notify(_) => "Notify",
            Control::Close(..) => "Close",
            Control::SocketClosed => "SocketClosed",
        })
    }
}

impl Connection {
    /// A message from the client. Waits while the connection is behind (so a fast client is
    /// slowed down by TCP, not buffered in memory).
    pub async fn receive(&self, data: Vec<u8>) {
        // A closed connection drops what arrives.
        let _ = self.data.send(data).await;
    }

    /// The user's access changed (see [`AccessChange`]).
    pub fn reauthorize(&self, change: AccessChange) {
        let _ = self.control.send(Control::Reauthorize(change));
    }

    /// The doc's copy in the log was replaced: the client throws its own away.
    pub fn reset_doc(&self, doc: &str) {
        let _ = self.control.send(Control::ResetDoc(doc.to_owned()));
    }

    /// Close the socket (from the host).
    pub fn close(&self, code: u16, reason: &str) {
        let _ = self.control.send(Control::Close(code, reason.to_owned()));
    }

    /// The socket closed (from either side): forget the connection.
    pub fn socket_closed(&self) {
        let _ = self.control.send(Control::SocketClosed);
    }
}

fn store_error(e: impl fmt::Display) -> StoreError {
    StoreError(e.to_string())
}

impl<S: LogStore> SyncHub<S> {
    pub fn new(store: Arc<S>, codec: Arc<dyn Codec>, options: Options) -> Self {
        SyncHub {
            inner: Arc::new(Inner {
                store,
                codec,
                options,
                workspaces: Mutex::new(HashMap::new()),
                next_id: AtomicU64::new(1),
            }),
        }
    }

    pub fn store(&self) -> &Arc<S> {
        &self.inner.store
    }

    pub fn codec(&self) -> &Arc<dyn Codec> {
        &self.inner.codec
    }

    /// Attach a socket that was allowed into `workspace`. Needs a tokio runtime.
    pub fn connect(&self, workspace: &str, peer: Arc<dyn Peer>, access: Access) -> Connection {
        let ws = self.workspace(workspace);
        let id = self.inner.next_id.fetch_add(1, Ordering::Relaxed);
        let (data_tx, data_rx) = mpsc::channel(RECEIVE_QUEUE);
        let (control_tx, control_rx) = mpsc::unbounded_channel();
        let poke = Arc::new(Poke::default());
        if let Ok(mut state) = ws.state.lock() {
            state.connections.insert(
                id,
                ConnRef {
                    control: control_tx.clone(),
                    poke: Arc::clone(&poke),
                    user_id: access.user_id.clone(),
                },
            );
        }
        let actor = Actor {
            hub: self.clone(),
            ws,
            id,
            peer,
            access,
            data: data_rx,
            control: control_rx,
            poke,
            mode: None,
            device_id: None,
            sent: 0,
            caught_up: false,
            open_docs: HashSet::new(),
            watching: HashSet::new(),
            mine: HashSet::new(),
            wiped: HashSet::new(),
            pump_wanted: false,
            slow_since: None,
            closed: false,
        };
        tokio::spawn(actor.run());
        Connection {
            data: data_tx,
            control: control_tx,
        }
    }

    fn workspace(&self, id: &str) -> Arc<Workspace> {
        let mut all = match self.inner.workspaces.lock() {
            Ok(all) => all,
            Err(poisoned) => poisoned.into_inner(),
        };
        Arc::clone(all.entry(id.to_owned()).or_insert_with(|| {
            Arc::new(Workspace {
                id: id.to_owned(),
                state: Mutex::new(WorkspaceState::default()),
                appending: tokio::sync::Mutex::new(()),
            })
        }))
    }

    fn existing(&self, id: &str) -> Option<Arc<Workspace>> {
        self.inner
            .workspaces
            .lock()
            .ok()
            .and_then(|all| all.get(id).cloned())
    }

    fn detach(&self, ws: &Arc<Workspace>, id: u64) {
        let empty = match ws.state.lock() {
            Ok(mut state) => {
                state.connections.remove(&id);
                state.connections.is_empty()
            }
            Err(_) => false,
        };
        if empty && let Ok(mut all) = self.inner.workspaces.lock() {
            let same = all.get(&ws.id).is_some_and(|w| Arc::ptr_eq(w, ws));
            let still_empty = ws.state.lock().is_ok_and(|s| s.connections.is_empty());
            if same && still_empty {
                all.remove(&ws.id);
            }
        }
    }

    /// Connections open now (all workspaces).
    pub fn connection_count(&self) -> usize {
        self.inner.workspaces.lock().map_or(0, |all| {
            all.values()
                .map(|w| w.state.lock().map_or(0, |s| s.connections.len()))
                .sum()
        })
    }

    /// The log changed outside this hub (a compaction, a replaced doc): send the new rows.
    pub fn notify(&self, workspace: &str) {
        if let Some(ws) = self.existing(workspace) {
            if let Ok(mut state) = ws.state.lock() {
                // The ring no longer reaches the end of the log.
                state.recent.clear();
            }
            ws.poke_all();
        }
    }

    /// Append rows made by the host (for `device`) and send them to every connection, in order
    /// with everything else.
    pub async fn append_as(
        &self,
        workspace: &str,
        updates: Vec<(String, Vec<u8>)>,
        device: &str,
        user: Option<&str>,
    ) -> Result<Vec<u64>, StoreError> {
        let rows: Vec<NewRow> = updates
            .into_iter()
            .map(|(doc_id, data)| NewRow {
                doc_id,
                data,
                device_id: Some(device.to_owned()),
                user_id: user.map(str::to_owned),
            })
            .collect();
        match self.existing(workspace) {
            Some(ws) => self.append(&ws, rows).await,
            None => {
                // Nobody is connected: store them; whoever connects next catches up.
                let ws_id = workspace.to_owned();
                let seqs = self.blocking(move |s| s.append(&ws_id, &rows)).await?;
                self.appended(workspace);
                Ok(seqs)
            }
        }
    }

    /// Send a notification (JSON) to every connection of `user` in the workspace.
    pub fn deliver(&self, workspace: &str, user: &str, payload: &str) {
        if let Some(ws) = self.existing(workspace)
            && let Ok(state) = ws.state.lock()
        {
            for c in state.connections.values() {
                if c.user_id.as_deref() == Some(user) {
                    let _ = c.control.send(Control::Notify(payload.to_owned()));
                }
            }
        }
    }

    /// Close every socket (shutdown).
    pub fn close_all(&self, code: u16, reason: &str) {
        let Ok(all) = self.inner.workspaces.lock() else {
            return;
        };
        for ws in all.values() {
            if let Ok(state) = ws.state.lock() {
                for c in state.connections.values() {
                    let _ = c.control.send(Control::Close(code, reason.to_owned()));
                }
            }
        }
    }

    fn appended(&self, workspace: &str) {
        if let Some(hook) = &self.inner.options.on_append {
            hook(workspace);
        }
    }

    async fn blocking<T: Send + 'static>(
        &self,
        f: impl FnOnce(&S) -> Result<T, StoreError> + Send + 'static,
    ) -> Result<T, StoreError> {
        let store = Arc::clone(&self.inner.store);
        tokio::task::spawn_blocking(move || f(&store))
            .await
            .map_err(store_error)?
    }

    /// Append in order and wake every connection of the workspace.
    async fn append(&self, ws: &Arc<Workspace>, rows: Vec<NewRow>) -> Result<Vec<u64>, StoreError> {
        let guard = ws.appending.lock().await;
        let rows = Arc::new(rows);
        let ws_id = ws.id.clone();
        let shared = Arc::clone(&rows);
        let seqs = self.blocking(move |s| s.append(&ws_id, &shared)).await?;
        if let Ok(mut state) = ws.state.lock() {
            for (seq, row) in seqs.iter().zip(rows.iter()) {
                state.recent.push_back(Arc::new(LoggedRow {
                    seq: *seq,
                    doc_id: row.doc_id.clone(),
                    data: row.data.clone(),
                    device_id: row.device_id.clone(),
                }));
            }
            while state.recent.len() > self.inner.options.ring_size {
                state.recent.pop_front();
            }
        }
        drop(guard);
        ws.poke_all();
        self.appended(&ws.id);
        Ok(seqs)
    }
}

/// Rows right after `cursor` from the ring, or `None` if it doesn't have the next one. The
/// bool says the run reached the newest row the ring has (rather than a gap).
fn from_ring(
    recent: &VecDeque<Arc<LoggedRow>>,
    cursor: u64,
    limit: usize,
) -> Option<(Vec<Arc<LoggedRow>>, bool)> {
    let last = recent.back()?;
    if cursor >= last.seq {
        return None;
    }
    let start = recent.partition_point(|r| r.seq <= cursor);
    let first = recent.get(start)?;
    if Some(first.seq) != cursor.checked_add(1) {
        return None;
    }
    let mut rows = vec![Arc::clone(first)];
    let mut i = start.saturating_add(1);
    while let Some(next) = recent.get(i) {
        if rows.len() >= limit || Some(next.seq) != rows.last().and_then(|r| r.seq.checked_add(1)) {
            break;
        }
        rows.push(Arc::clone(next));
        i = i.saturating_add(1);
    }
    Some((rows, i >= recent.len()))
}

enum Fail {
    /// The client broke the protocol: tell it why and close.
    Protocol(String),
    /// Not the client's fault.
    Server(String),
}

impl From<StoreError> for Fail {
    fn from(e: StoreError) -> Self {
        Fail::Server(e.0)
    }
}

type Step<T = ()> = Result<T, Fail>;

fn protocol(message: impl Into<String>) -> Fail {
    Fail::Protocol(message.into())
}

struct Actor<S> {
    hub: SyncHub<S>,
    ws: Arc<Workspace>,
    id: u64,
    peer: Arc<dyn Peer>,
    access: Access,
    data: mpsc::Receiver<Vec<u8>>,
    control: mpsc::UnboundedReceiver<Control>,
    poke: Arc<Poke>,
    mode: Option<SyncMode>,
    device_id: Option<String>,
    sent: u64,
    caught_up: bool,
    open_docs: HashSet<String>,
    watching: HashSet<String>,
    /// Rows this connection appended and hasn't passed yet: the client has them.
    mine: HashSet<u64>,
    /// Docs this connection revoked or reset: their rows are always sent back.
    wiped: HashSet<String>,
    pump_wanted: bool,
    slow_since: Option<Instant>,
    closed: bool,
}

impl<S: LogStore> Actor<S> {
    async fn run(mut self) {
        while !self.closed {
            if let Ok(c) = self.control.try_recv() {
                self.on_control(c).await;
                continue;
            }
            if self.poke.take() && self.mode.is_some_and(|m| m != SyncMode::Signal) {
                self.pump_wanted = true;
            }
            if self.pump_wanted {
                if self.peer.buffered() <= self.hub.inner.options.max_buffered {
                    self.slow_since = None;
                    // Interleave the client's messages with pump steps.
                    if let Ok(d) = self.data.try_recv() {
                        self.on_data(d).await;
                    } else {
                        let step = self.pump_step().await;
                        self.settle(step);
                    }
                    continue;
                }
                let since = *self.slow_since.get_or_insert_with(Instant::now);
                if since.elapsed() > self.hub.inner.options.slow_timeout {
                    self.close(close_code::SLOW, "Too slow");
                    break;
                }
                tokio::select! {
                    biased;
                    c = self.control.recv() => match c {
                        Some(c) => self.on_control(c).await,
                        None => break,
                    },
                    d = self.data.recv() => match d {
                        Some(d) => self.on_data(d).await,
                        None => self.closed = true,
                    },
                    () = tokio::time::sleep(ROOM_POLL) => {}
                }
                continue;
            }
            tokio::select! {
                biased;
                c = self.control.recv() => match c {
                    Some(c) => self.on_control(c).await,
                    None => break,
                },
                () = self.poke.notify.notified() => {}
                d = self.data.recv() => match d {
                    Some(d) => self.on_data(d).await,
                    // The socket side let go of the connection.
                    None => self.closed = true,
                },
            }
        }
        self.closed = true;
        self.watching.clear();
        self.hub.detach(&self.ws, self.id);
    }

    fn options(&self) -> &Options {
        &self.hub.inner.options
    }

    fn can_read(&self, doc: &str) -> bool {
        self.access.policy.as_ref().is_none_or(|p| p.can_read(doc))
    }

    fn send(&self, message: &ServerMessage) {
        if !self.closed {
            self.peer.send(encode_server(message));
        }
    }

    fn close(&mut self, code: u16, reason: &str) {
        if self.closed {
            return;
        }
        self.closed = true;
        self.peer.close(code, reason);
    }

    fn settle(&mut self, step: Step) {
        let Err(fail) = step else { return };
        if self.closed {
            return;
        }
        match fail {
            Fail::Protocol(message) => {
                self.send(&ServerMessage::Error {
                    code: "protocol".into(),
                    message: message.clone(),
                });
                let reason: String = message.chars().take(100).collect();
                self.close(close_code::PROTOCOL, &reason);
            }
            Fail::Server(message) => {
                if let Some(hook) = &self.options().on_error {
                    hook(&message);
                }
                self.send(&ServerMessage::Error {
                    code: "server".into(),
                    message: "Server error".into(),
                });
                self.close(1011, "Server error");
            }
        }
    }

    async fn on_control(&mut self, control: Control) {
        let step = match control {
            Control::Reauthorize(change) => self.reauthorize(change).await,
            Control::ResetDoc(doc) => self.reset_doc(doc).await,
            Control::Notify(payload) => {
                self.send(&ServerMessage::Notify { payload });
                Ok(())
            }
            Control::Close(code, reason) => {
                self.close(code, &reason);
                Ok(())
            }
            Control::SocketClosed => {
                self.closed = true;
                Ok(())
            }
        };
        self.settle(step);
    }

    async fn on_data(&mut self, data: Vec<u8>) {
        let step = self.handle(&data).await;
        self.settle(step);
    }

    async fn doc_state(&self, doc: &str) -> Step<Vec<u8>> {
        let ws = self.ws.id.clone();
        let doc = doc.to_owned();
        let state = self.hub.blocking(move |s| s.doc_state(&ws, &doc)).await?;
        Ok(state.unwrap_or_else(|| self.hub.inner.codec.empty()))
    }

    /// Wait while the socket's buffer is full; false if the connection closed meanwhile.
    async fn wait_for_room(&mut self) -> bool {
        let start = Instant::now();
        while !self.closed && self.peer.buffered() > self.options().max_buffered {
            if start.elapsed() > self.options().slow_timeout {
                self.close(close_code::SLOW, "Too slow");
                return false;
            }
            tokio::time::sleep(ROOM_POLL).await;
        }
        !self.closed
    }

    async fn reauthorize(&mut self, change: AccessChange) -> Step {
        // The new policy first: rows appended from here on are filtered by it.
        self.access.policy = Some(change.policy);
        self.access.scopes = Some(change.scopes.clone());
        if change.reconcile.is_some() {
            self.access.reconcile = change.reconcile;
        }
        if self.mode.is_none() {
            return Ok(()); // hello will send the scopes
        }
        if !self
            .send_changes(&change.gained, &change.lost, &change.lost_scopes)
            .await?
        {
            return Ok(());
        }
        self.send(&ServerMessage::Access {
            scopes: change.scopes,
        });
        Ok(())
    }

    /// Revoke `lost`, then (replicas) backfill `gained`. False if the connection closed.
    async fn send_changes(
        &mut self,
        gained: &[String],
        lost: &[String],
        lost_scopes: &[String],
    ) -> Step<bool> {
        let chunks: Vec<&[String]> = if lost.is_empty() {
            if lost_scopes.is_empty() {
                vec![]
            } else {
                vec![&[]]
            }
        } else {
            lost.chunks(1000).collect()
        };
        let last = chunks.len().saturating_sub(1);
        for (i, doc_ids) in chunks.into_iter().enumerate() {
            for id in doc_ids {
                self.open_docs.remove(id);
                self.wiped.insert(id.clone());
                self.watching.remove(id);
            }
            self.send(&ServerMessage::Revoke {
                doc_ids: doc_ids.to_vec(),
                scopes: if i == last {
                    lost_scopes.to_vec()
                } else {
                    vec![]
                },
            });
        }
        if self.mode != Some(SyncMode::Replica) {
            return Ok(!self.closed);
        }
        let mut items = Vec::new();
        let mut bytes = 0usize;
        for doc in gained {
            if !self.can_read(doc) {
                continue;
            }
            let ws = self.ws.id.clone();
            let id = doc.clone();
            let Some(state) = self.hub.blocking(move |s| s.doc_state(&ws, &id)).await? else {
                continue;
            };
            if self.closed {
                return Ok(false);
            }
            bytes = bytes.saturating_add(state.len());
            items.push(DocUpdate {
                doc_id: doc.clone(),
                update: state,
            });
            if bytes >= self.options().batch_bytes {
                if !self.wait_for_room().await {
                    return Ok(false);
                }
                self.send(&ServerMessage::Backfill {
                    items: std::mem::take(&mut items),
                });
                bytes = 0;
            }
        }
        if !items.is_empty() {
            if !self.wait_for_room().await {
                return Ok(false);
            }
            self.send(&ServerMessage::Backfill { items });
        }
        Ok(!self.closed)
    }

    async fn reset_doc(&mut self, doc: String) -> Step {
        if self.closed || self.mode.is_none() || !self.can_read(&doc) {
            return Ok(());
        }
        if self.mode == Some(SyncMode::Partial) && !self.open_docs.contains(&doc) {
            return Ok(());
        }
        let update = self.doc_state(&doc).await?;
        self.wiped.insert(doc.clone());
        self.send(&ServerMessage::State {
            doc_id: doc,
            update,
        });
        Ok(())
    }

    async fn handle(&mut self, data: &[u8]) -> Step {
        if self.closed {
            return Ok(());
        }
        let message = decode_client(data).map_err(|e| protocol(e.ts_message()))?;
        if self.mode.is_none() && !matches!(message, ClientMessage::Hello { .. }) {
            return Err(protocol("Expected hello"));
        }
        match message {
            ClientMessage::Hello {
                protocol: version,
                mode,
                cursor,
                device_id,
                known,
            } => self.hello(version, mode, cursor, device_id, known).await,
            ClientMessage::Push { items } => self.push(items).await,
            ClientMessage::Open { doc_id } => {
                if self.mode != Some(SyncMode::Partial) {
                    return Err(protocol("Only partial clients open docs"));
                }
                if self.open_docs.len() >= self.options().max_open_docs {
                    return Err(protocol("Too many open docs"));
                }
                if !self.can_read(&doc_id) {
                    self.send(&ServerMessage::Refused { doc_id });
                    return Ok(());
                }
                // Opened first, then read: anything appended in between is sent again by the
                // pump, which Yjs ignores.
                self.open_docs.insert(doc_id.clone());
                let update = self.doc_state(&doc_id).await?;
                self.send(&ServerMessage::State { doc_id, update });
                Ok(())
            }
            ClientMessage::Close { doc_id } => {
                self.open_docs.remove(&doc_id);
                Ok(())
            }
            ClientMessage::Watch { doc_id } => {
                if self.watching.contains(&doc_id) || !self.can_read(&doc_id) {
                    return Ok(());
                }
                if self.watching.len() >= self.options().max_open_docs {
                    return Err(protocol("Too many watched docs"));
                }
                self.watching.insert(doc_id);
                Ok(())
            }
            ClientMessage::Unwatch { doc_id } => {
                self.watching.remove(&doc_id);
                Ok(())
            }
            // Presence and online checks aren't relayed yet (see the crate docs): dropped, as
            // main's server drops those it may not pass on.
            ClientMessage::Awareness { .. }
            | ClientMessage::Ping { .. }
            | ClientMessage::Pong { .. } => Ok(()),
        }
    }

    async fn hello(
        &mut self,
        version: u64,
        mode: SyncMode,
        cursor: u64,
        device_id: String,
        known: Vec<String>,
    ) -> Step {
        if self.mode.is_some() {
            return Err(protocol("Hello twice"));
        }
        if version != PROTOCOL_VERSION {
            self.send(&ServerMessage::Error {
                code: "version".into(),
                message: format!(
                    "This server speaks sync protocol {PROTOCOL_VERSION}; update the app."
                ),
            });
            self.close(close_code::PROTOCOL, "Protocol version");
            return Ok(());
        }
        let ws = self.ws.id.clone();
        let latest = self.hub.blocking(move |s| s.latest(&ws)).await?;
        self.device_id = (!device_id.is_empty()).then_some(device_id);
        if mode == SyncMode::Signal {
            self.mode = Some(mode);
            self.sent = latest;
            self.caught_up = true;
            self.send(&ServerMessage::CaughtUp { cursor: latest });
            return Ok(());
        }
        // A replica catches up from its cursor; one ahead of the log means the server lost
        // data (restored from a backup): start over from 0.
        self.sent = match mode {
            SyncMode::Partial => latest,
            _ if cursor > latest => 0,
            _ => cursor,
        };
        self.mode = Some(mode);
        if mode == SyncMode::Replica
            && let Some(reconcile) = self.access.reconcile.clone()
        {
            let sent = self.sent;
            let changes = tokio::task::spawn_blocking(move || reconcile.reconcile(&known, sent))
                .await
                .map_err(store_error)??;
            if !self
                .send_changes(&changes.gained, &changes.lost, &changes.lost_scopes)
                .await?
            {
                return Ok(());
            }
        }
        if let Some(scopes) = self.access.scopes.clone() {
            self.send(&ServerMessage::Access { scopes });
        }
        self.pump_wanted = true;
        Ok(())
    }

    async fn push(&mut self, items: Vec<ws_proto::PushItem>) -> Step {
        if self.mode == Some(SyncMode::Signal) {
            return Err(protocol("Signal connections don’t push"));
        }
        let codec = Arc::clone(&self.hub.inner.codec);
        for item in &items {
            if !codec.check(&item.update) {
                return Err(protocol(format!("Malformed update for {}", item.doc_id)));
            }
        }
        // One at a time: allowing an item can place a new doc, which the next relies on.
        let mut allowed = vec![false; items.len()];
        let mut accepted_by_doc: HashMap<&str, Vec<&[u8]>> = HashMap::new();
        let policy = self.access.policy.clone();
        let check = |item: &ws_proto::PushItem, accepted: &HashMap<&str, Vec<&[u8]>>| {
            let Some(policy) = &policy else { return true };
            let mut ok = policy.can_write(&item.doc_id, item.scope.as_deref());
            if ok {
                let earlier = accepted
                    .get(item.doc_id.as_str())
                    .map_or(&[][..], Vec::as_slice);
                ok = policy.check_update(&item.doc_id, &item.update, earlier);
            }
            ok
        };
        // A doc refused once waits (its later items too, to stay in order)...
        let mut waiting: HashSet<&str> = HashSet::new();
        for (i, item) in items.iter().enumerate() {
            if waiting.contains(item.doc_id.as_str()) {
                continue;
            }
            if check(item, &accepted_by_doc) {
                if let Some(slot) = allowed.get_mut(i) {
                    *slot = true;
                }
                accepted_by_doc
                    .entry(item.doc_id.as_str())
                    .or_default()
                    .push(&item.update);
            } else {
                waiting.insert(item.doc_id.as_str());
            }
        }
        // ...and is asked again after the rest: what it needed may have come later.
        let mut refused: HashSet<&str> = HashSet::new();
        for (i, item) in items.iter().enumerate() {
            let doc = item.doc_id.as_str();
            if allowed.get(i).copied().unwrap_or(true)
                || !waiting.contains(doc)
                || refused.contains(doc)
            {
                continue;
            }
            if check(item, &accepted_by_doc) {
                if let Some(slot) = allowed.get_mut(i) {
                    *slot = true;
                }
                accepted_by_doc.entry(doc).or_default().push(&item.update);
            } else {
                refused.insert(doc);
            }
        }
        drop(accepted_by_doc);
        if self.closed {
            return Ok(());
        }
        let accepted: Vec<&ws_proto::PushItem> = items
            .iter()
            .zip(&allowed)
            .filter_map(|(item, ok)| ok.then_some(item))
            .collect();
        let seqs = if accepted.is_empty() {
            vec![]
        } else {
            let rows = accepted
                .iter()
                .map(|i| NewRow {
                    doc_id: i.doc_id.clone(),
                    data: i.update.clone(),
                    device_id: self.device_id.clone(),
                    user_id: self.access.user_id.clone(),
                })
                .collect();
            self.hub.append(&self.ws, rows).await?
        };
        for (item, seq) in accepted.iter().zip(&seqs) {
            if !self.wiped.contains(&item.doc_id) {
                self.mine.insert(*seq);
            }
        }
        let mut acks = Vec::with_capacity(items.len());
        let mut accepted_iter = seqs.iter();
        for (item, ok) in items.iter().zip(&allowed) {
            let seq = if *ok {
                accepted_iter.next().copied()
            } else {
                None
            };
            acks.push(AckItem {
                local_id: item.local_id,
                seq: seq.unwrap_or(0),
                denied: seq.is_none(),
            });
        }
        self.send(&ServerMessage::Ack { items: acks });
        // What the client has of a denied doc isn't the server's: send the server's copy, or
        // take the doc away if it can't even read it.
        let mut denied: Vec<&str> = Vec::new();
        for (item, ok) in items.iter().zip(&allowed) {
            if !ok && !denied.contains(&item.doc_id.as_str()) {
                denied.push(&item.doc_id);
            }
        }
        let mut unreadable = Vec::new();
        for doc in denied {
            if !self.can_read(doc) {
                unreadable.push(doc.to_owned());
                continue;
            }
            let update = self.doc_state(doc).await?;
            self.wiped.insert(doc.to_owned());
            self.send(&ServerMessage::State {
                doc_id: doc.to_owned(),
                update,
            });
        }
        if !unreadable.is_empty() {
            for doc in &unreadable {
                self.wiped.insert(doc.clone());
            }
            self.send(&ServerMessage::Revoke {
                doc_ids: unreadable,
                scopes: vec![],
            });
        }
        Ok(())
    }

    /// One step of the pump: one batch of rows, from the ring or the store.
    async fn pump_step(&mut self) -> Step {
        let batch_rows = self.options().batch_rows.max(1);
        let ring = self
            .ws
            .state
            .lock()
            .ok()
            .and_then(|s| from_ring(&s.recent, self.sent, batch_rows));
        if let Some((rows, at_end)) = ring {
            self.send_rows(&rows)?;
            if at_end {
                self.finish_pump();
            }
            return Ok(());
        }
        let ws = self.ws.id.clone();
        let sent = self.sent;
        let rows = self
            .hub
            .blocking(move |s| s.since(&ws, sent, batch_rows))
            .await?;
        if self.closed {
            return Ok(());
        }
        let short = rows.len() < batch_rows;
        if !rows.is_empty() {
            let rows: Vec<Arc<LoggedRow>> = rows.into_iter().map(Arc::new).collect();
            self.send_rows(&rows)?;
        }
        // A short read means the end of the log (as of that read); later appends poke again.
        if short {
            self.finish_pump();
        }
        Ok(())
    }

    fn finish_pump(&mut self) {
        self.pump_wanted = false;
        if !self.caught_up {
            self.caught_up = true;
            self.send(&ServerMessage::CaughtUp { cursor: self.sent });
        }
    }

    /// Send rows (in seq order) as `updates` of about `batch_bytes`, each doc's rows merged.
    /// Skipped, though the cursor moves: rows this connection pushed, docs it may not read,
    /// and for partial clients docs it hasn't opened.
    fn send_rows(&mut self, rows: &[Arc<LoggedRow>]) -> Step {
        let batch_bytes = self.options().batch_bytes;
        let replica = self.mode == Some(SyncMode::Replica);
        let mut order: Vec<String> = Vec::new();
        let mut chunk: HashMap<String, Vec<Arc<LoggedRow>>> = HashMap::new();
        let mut bytes = 0usize;
        for row in rows {
            let own = self.mine.remove(&row.seq);
            let wanted =
                (replica || self.open_docs.contains(&row.doc_id)) && self.can_read(&row.doc_id);
            if !own && wanted {
                chunk
                    .entry(row.doc_id.clone())
                    .or_insert_with(|| {
                        order.push(row.doc_id.clone());
                        Vec::new()
                    })
                    .push(Arc::clone(row));
                bytes = bytes.saturating_add(row.data.len());
            }
            if bytes >= batch_bytes {
                self.flush(&mut order, &mut chunk, row.seq)?;
                bytes = 0;
            }
        }
        if let Some(last) = rows.last()
            && last.seq > self.sent
        {
            self.flush(&mut order, &mut chunk, last.seq)?;
        }
        Ok(())
    }

    fn flush(
        &mut self,
        order: &mut Vec<String>,
        chunk: &mut HashMap<String, Vec<Arc<LoggedRow>>>,
        cursor: u64,
    ) -> Step {
        let codec = &self.hub.inner.codec;
        let mut items = Vec::with_capacity(order.len());
        for doc in order.drain(..) {
            let Some(list) = chunk.remove(&doc) else {
                continue;
            };
            let parts: Vec<&[u8]> = list.iter().map(|r| r.data.as_slice()).collect();
            let update = codec
                .merge(&parts)
                .ok_or_else(|| Fail::Server(format!("can't merge doc {doc}")))?;
            items.push(DocUpdate {
                doc_id: doc,
                update,
            });
        }
        if !items.is_empty() || self.mode == Some(SyncMode::Replica) {
            self.send(&ServerMessage::Updates { cursor, items });
        }
        self.sent = cursor;
        Ok(())
    }
}
