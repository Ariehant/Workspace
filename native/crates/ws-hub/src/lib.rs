//! The local hub as a memory-safe daemon: one small process per person on this computer, on
//! one port of 127.0.0.1, that the Workspace apps sync through. It does what main's
//! `packages/hub` server does, over the encrypted store (`ws-store`) instead of a plaintext
//! SQLite file:
//!
//! - `WS  /api/sync/<workspace>`: sync protocol v8 ([`ws_sync::SyncHub`]).
//! - `HEAD/GET/PUT /api/workspaces/<workspace>/files/<id>`: attachments, STREAM-encrypted on
//!   disk.
//! - `GET /hub/info`, `POST /hub/workspaces`, `POST /hub/shutdown`.
//!
//! Every request needs the token from `hub.json` (readable by this user only, compared in
//! constant time) and a `Host` of 127.0.0.1 or localhost at the hub's port, so a web page
//! can't reach it through a rebound name. It exits once nothing has used it for a while; the
//! apps start it again.
//!
//! The sync with a server is end-to-end encrypted ([`upstream`]). Not here yet: the local
//! REST/MCP API and AI agents (still main's Node hub), presence, and the protocol's ping.

#![forbid(unsafe_code)]

mod log;
pub mod upstream;

use std::{
    fmt,
    fs::{self, File, OpenOptions},
    io::{self, Read, Write},
    net::Ipv4Addr,
    path::{Path, PathBuf},
    sync::{
        Arc, Mutex,
        atomic::{AtomicU16, AtomicUsize, Ordering},
    },
    time::{Duration, Instant},
};

use axum::{
    Json, Router,
    body::{Body, Bytes},
    extract::{
        DefaultBodyLimit, Path as UrlPath, Request, State,
        ws::{CloseFrame, Message, WebSocket, WebSocketUpgrade},
    },
    http::{HeaderMap, HeaderValue, StatusCode, header},
    middleware::{self, Next},
    response::{IntoResponse, Response},
    routing::{get, post},
};
use futures_util::{SinkExt, StreamExt};
use percent_encoding::{NON_ALPHANUMERIC, percent_decode_str, utf8_percent_encode};
use serde::{Deserialize, Serialize};
use subtle::ConstantTimeEq;
use tokio::{
    net::TcpListener,
    sync::{mpsc, watch},
};
use ws_proto::{MAX_CLIENT_MESSAGE_BYTES, PROTOCOL_VERSION, close_code};
use ws_store::{Store, seal_file};
use ws_sync::{Access, Codec, LogStore, Options, Peer, SyncHub, YjsCodec};

pub use log::{COMPACT_MIN_ROWS, StoreLog};
pub use upstream::{E2eIdentity, SyncSummary, UpstreamError, UpstreamLink};

/// The port the hub asks for first (another one if it's taken), as on main.
pub const HUB_PORT: u16 = 47821;
/// The hub's own API (`hub.json`, `/hub/…`), as on main.
pub const HUB_API: u32 = 1;
/// Attachments up to this size.
pub const MAX_FILE_BYTES: u64 = 1024 * 1024 * 1024;
/// Sockets are pinged this often (the apps drop a link silent for 75 s).
const PING: Duration = Duration::from_secs(30);
/// After the hub sends a close frame, how long the other side has to answer it.
const CLOSE_GRACE: Duration = Duration::from_secs(2);
/// JSON request bodies up to this size.
const MAX_JSON_BYTES: usize = 64 * 1024;
/// The person on this computer, as the sync hub names them.
const LOCAL_USER: &str = "local";

pub type LogHook = Arc<dyn Fn(&str) + Send + Sync>;

/// How to run a hub.
#[derive(Clone)]
pub struct HubOptions {
    /// Its folder: `hub.lock`, `hub.json` and the encrypted store.
    pub dir: PathBuf,
    /// The app version this hub comes with.
    pub version: String,
    /// The port to ask for first; 0: any free port.
    pub port: u16,
    /// Exit after this long unused.
    pub idle: Duration,
    pub log: Option<LogHook>,
}

impl HubOptions {
    pub fn new(dir: impl Into<PathBuf>, version: impl Into<String>) -> Self {
        HubOptions {
            dir: dir.into(),
            version: version.into(),
            port: HUB_PORT,
            idle: Duration::from_secs(60),
            log: None,
        }
    }
}

impl fmt::Debug for HubOptions {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("HubOptions")
            .field("dir", &self.dir)
            .field("version", &self.version)
            .field("port", &self.port)
            .field("idle", &self.idle)
            .finish_non_exhaustive()
    }
}

#[derive(Debug)]
pub enum HubError {
    /// Another hub holds the lock (its pid, if it wrote one).
    Running(Option<u32>),
    Io(io::Error),
    Store(ws_store::Error),
}

impl fmt::Display for HubError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            HubError::Running(Some(pid)) => write!(f, "a hub is already running (pid {pid})"),
            HubError::Running(None) => f.write_str("a hub is already running"),
            HubError::Io(e) => write!(f, "i/o: {e}"),
            HubError::Store(e) => write!(f, "store: {e}"),
        }
    }
}

impl std::error::Error for HubError {}

impl From<io::Error> for HubError {
    fn from(e: io::Error) -> Self {
        HubError::Io(e)
    }
}

impl From<ws_store::Error> for HubError {
    fn from(e: ws_store::Error) -> Self {
        HubError::Store(e)
    }
}

/// `hub.json`: how an app finds the running hub.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct HubFile {
    pub port: u16,
    pub token: String,
    pub pid: u32,
    pub version: String,
    pub api: u32,
    pub sync: u64,
}

pub fn hub_file_path(dir: &Path) -> PathBuf {
    dir.join("hub.json")
}

pub fn lock_path(dir: &Path) -> PathBuf {
    dir.join("hub.lock")
}

/// The encrypted store's folder inside the hub's.
pub fn store_dir(dir: &Path) -> PathBuf {
    dir.join("store")
}

struct Shared {
    log: Arc<StoreLog>,
    sync: SyncHub<StoreLog>,
    version: String,
    /// `Bearer <token>`, as the header must read.
    expected: Vec<u8>,
    port: AtomicU16,
    sockets: AtomicUsize,
    requests: AtomicUsize,
    last_used: Mutex<Instant>,
    closing: watch::Sender<bool>,
    hook: Option<LogHook>,
}

impl Shared {
    fn say(&self, line: &str) {
        if let Some(hook) = &self.hook {
            hook(line);
        }
    }

    fn touch(&self) {
        if let Ok(mut t) = self.last_used.lock() {
            *t = Instant::now();
        }
    }

    fn idle_for(&self) -> Duration {
        self.last_used
            .lock()
            .map_or(Duration::ZERO, |t| t.elapsed())
    }

    fn is_closing(&self) -> bool {
        *self.closing.borrow()
    }

    fn close(&self) {
        self.closing.send_replace(true);
    }

    fn busy(self: &Arc<Self>) -> Busy {
        self.requests.fetch_add(1, Ordering::AcqRel);
        self.touch();
        Busy(Arc::clone(self))
    }
}

/// Counts a request (or a download still streaming) as use of the hub.
struct Busy(Arc<Shared>);

impl Drop for Busy {
    fn drop(&mut self) {
        self.0.requests.fetch_sub(1, Ordering::AcqRel);
        self.0.touch();
    }
}

/// A running hub.
pub struct RunningHub {
    shared: Arc<Shared>,
    token: String,
    closed: watch::Receiver<bool>,
}

impl fmt::Debug for RunningHub {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("RunningHub")
            .field("port", &self.port())
            .finish_non_exhaustive()
    }
}

impl RunningHub {
    pub fn port(&self) -> u16 {
        self.shared.port.load(Ordering::Acquire)
    }

    pub fn token(&self) -> &str {
        &self.token
    }

    /// Open sync sockets.
    pub fn connections(&self) -> usize {
        self.shared.sockets.load(Ordering::Acquire)
    }

    pub fn log(&self) -> &Arc<StoreLog> {
        &self.shared.log
    }

    pub fn sync(&self) -> &SyncHub<StoreLog> {
        &self.shared.sync
    }

    /// "Sync now" with an end-to-end server: see [`upstream`].
    pub async fn sync_upstream(
        &self,
        workspace: &str,
        link: &UpstreamLink,
        me: &E2eIdentity,
    ) -> Result<SyncSummary, UpstreamError> {
        let _busy = self.shared.busy();
        upstream::sync_once(&self.shared.log, &self.shared.sync, workspace, link, me).await
    }

    /// Shuts down and waits until it has.
    pub async fn close(&self) {
        self.shared.close();
        self.closed().await;
    }

    /// Waits until the hub has shut down (asked to, or idle).
    pub async fn closed(&self) {
        let mut closed = self.closed.clone();
        let _ = closed.wait_for(|c| *c).await;
    }
}

fn fail(status: StatusCode, error: &str, message: &str) -> Response {
    (
        status,
        Json(serde_json::json!({ "error": error, "message": message })),
    )
        .into_response()
}

fn valid_id(id: &str, dots: bool) -> bool {
    (1..=128).contains(&id.len())
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-' || (dots && b == b'.'))
}

fn random_token() -> Result<String, HubError> {
    let mut b = [0u8; 32];
    getrandom::fill(&mut b).map_err(|_| HubError::Io(io::Error::other("no randomness")))?;
    Ok(b.iter().map(|x| format!("{x:02x}")).collect())
}

/// Takes `hub.lock`: an OS lock, so one left by a dead process is free again.
fn take_lock(dir: &Path) -> Result<File, HubError> {
    let path = lock_path(dir);
    let mut file = OpenOptions::new()
        .create(true)
        .truncate(false)
        .read(true)
        .write(true)
        .open(&path)?;
    match file.try_lock() {
        Ok(()) => {}
        Err(fs::TryLockError::WouldBlock) => {
            let mut text = String::new();
            let _ = file.read_to_string(&mut text);
            return Err(HubError::Running(text.trim().parse().ok()));
        }
        Err(fs::TryLockError::Error(e)) => return Err(e.into()),
    }
    restrict(&path)?;
    file.set_len(0)?;
    file.write_all(std::process::id().to_string().as_bytes())?;
    file.sync_all()?;
    Ok(file)
}

fn restrict(path: &Path) -> io::Result<()> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mode = if path.is_dir() { 0o700 } else { 0o600 };
        fs::set_permissions(path, fs::Permissions::from_mode(mode))?;
    }
    #[cfg(not(unix))]
    let _ = path;
    Ok(())
}

/// Writes `hub.json` whole (a temp file renamed into place), readable by this user only.
fn write_hub_file(dir: &Path, file: &HubFile) -> io::Result<()> {
    let path = hub_file_path(dir);
    let temp = dir.join(format!("hub.json.{}.tmp", file.pid));
    {
        let mut opts = OpenOptions::new();
        opts.write(true).create(true).truncate(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            opts.mode(0o600);
        }
        let mut f = opts.open(&temp)?;
        f.write_all(&serde_json::to_vec(file).map_err(io::Error::other)?)?;
        f.sync_all()?;
    }
    restrict(&temp)?;
    fs::rename(&temp, &path)
}

/// Starts a hub in `options.dir`. `open` opens (or makes) the store once the lock is held.
pub async fn start(
    options: HubOptions,
    open: impl FnOnce(&Path) -> Result<Store, ws_store::Error>,
) -> Result<RunningHub, HubError> {
    let dir = options.dir.clone();
    fs::create_dir_all(&dir)?;
    restrict(&dir)?;
    let lock = take_lock(&dir)?;
    fs::create_dir_all(store_dir(&dir))?;
    restrict(&store_dir(&dir))?;
    let store = open(&store_dir(&dir))?;
    let codec: Arc<dyn Codec> = Arc::new(YjsCodec);
    let log = Arc::new(StoreLog::new(store, Arc::clone(&codec)));

    let hook = options.log.clone();
    let sync_options = Options {
        on_error: hook.clone().map(|h| -> Arc<dyn Fn(&str) + Send + Sync> {
            Arc::new(move |e: &str| h(&format!("sync error: {e}")))
        }),
        ..Options::default()
    };
    let sync = SyncHub::new(Arc::clone(&log), codec, sync_options);

    let listener = match TcpListener::bind((Ipv4Addr::LOCALHOST, options.port)).await {
        Ok(l) => l,
        Err(e) if e.kind() == io::ErrorKind::AddrInUse && options.port != 0 => {
            TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await?
        }
        Err(e) => return Err(e.into()),
    };
    let port = listener.local_addr()?.port();
    let token = random_token()?;
    let (closing, _) = watch::channel(false);
    let shared = Arc::new(Shared {
        log,
        sync,
        version: options.version.clone(),
        expected: format!("Bearer {token}").into_bytes(),
        port: AtomicU16::new(port),
        sockets: AtomicUsize::new(0),
        requests: AtomicUsize::new(0),
        last_used: Mutex::new(Instant::now()),
        closing,
        hook,
    });

    let app = Router::new()
        .route("/hub/info", get(info))
        .route("/hub/workspaces", post(add_workspace))
        .route("/hub/shutdown", post(shutdown))
        .route("/api/sync/{workspace}", get(sync_socket))
        .route(
            "/api/workspaces/{workspace}/files/{id}",
            get(file_get).head(file_head).put(file_put),
        )
        .fallback(|| async { fail(StatusCode::NOT_FOUND, "not_found", "Not found") })
        .layer(DefaultBodyLimit::max(MAX_JSON_BYTES))
        .layer(middleware::from_fn_with_state(Arc::clone(&shared), guard))
        .with_state(Arc::clone(&shared));

    let mut stop = shared.closing.subscribe();
    let server = tokio::spawn(
        axum::serve(listener, app)
            .with_graceful_shutdown(async move {
                let _ = stop.wait_for(|c| *c).await;
            })
            .into_future(),
    );

    // Tell the apps where it is: written last, so they never find a hub that isn't listening.
    let pid = std::process::id();
    write_hub_file(
        &dir,
        &HubFile {
            port,
            token: token.clone(),
            pid,
            version: options.version.clone(),
            api: HUB_API,
            sync: PROTOCOL_VERSION,
        },
    )?;
    shared.say(&format!(
        "hub {} listening on 127.0.0.1:{port}",
        options.version
    ));

    // Idle: nothing open, nothing asked, for `idle`.
    let idle = options.idle;
    let watcher = Arc::clone(&shared);
    tokio::spawn(async move {
        let step = idle
            .checked_div(4)
            .unwrap_or_default()
            .clamp(Duration::from_millis(50), Duration::from_secs(5));
        let mut closing = watcher.closing.subscribe();
        loop {
            tokio::select! {
                _ = tokio::time::sleep(step) => {}
                _ = closing.wait_for(|c| *c) => return,
            }
            if watcher.sockets.load(Ordering::Acquire) == 0
                && watcher.requests.load(Ordering::Acquire) == 0
                && watcher.idle_for() >= idle
            {
                watcher.say("idle: shutting down");
                watcher.close();
                return;
            }
        }
    });

    // Shutting down: sockets, server, compaction, files.
    let (done_tx, done_rx) = watch::channel(false);
    let closer = Arc::clone(&shared);
    tokio::spawn(async move {
        let mut closing = closer.closing.subscribe();
        let _ = closing.wait_for(|c| *c).await;
        closer
            .sync
            .close_all(close_code::GOING_AWAY, "Hub shutting down");
        let mut server = server;
        if tokio::time::timeout(Duration::from_secs(5), &mut server)
            .await
            .is_err()
        {
            server.abort();
        }
        // Keep the log short for next time.
        let compactor = Arc::clone(&closer);
        let compacted = tokio::task::spawn_blocking(move || {
            let workspaces = compactor.log.lock().and_then(|s| {
                s.hub_workspaces()
                    .map_err(|e| ws_sync::StoreError(e.to_string()))
            })?;
            for w in workspaces {
                compactor.log.compact(&w.id, COMPACT_MIN_ROWS)?;
            }
            if let Ok(store) = compactor.log.lock() {
                let _ = store.checkpoint();
            }
            Ok::<(), ws_sync::StoreError>(())
        })
        .await;
        if let Ok(Err(e)) = compacted {
            closer.say(&format!("compaction failed: {e}"));
        }
        // Only this hub's file: a newer hub may have written its own meanwhile.
        if let Ok(text) = fs::read(hub_file_path(&dir))
            && serde_json::from_slice::<HubFile>(&text).is_ok_and(|f| f.pid == pid)
        {
            let _ = fs::remove_file(hub_file_path(&dir));
        }
        let _ = fs::remove_file(lock_path(&dir));
        drop(lock);
        closer.say("hub closed");
        done_tx.send_replace(true);
    });

    Ok(RunningHub {
        shared,
        token,
        closed: done_rx,
    })
}

/// Every request: not while closing, a `Host` of this port on loopback, and the token.
async fn guard(State(st): State<Arc<Shared>>, request: Request, next: Next) -> Response {
    st.touch();
    if st.is_closing() {
        return fail(
            StatusCode::SERVICE_UNAVAILABLE,
            "closing",
            "The hub is shutting down",
        );
    }
    let port = st.port.load(Ordering::Acquire);
    let headers = request.headers();
    let host = headers
        .get(header::HOST)
        .and_then(|h| h.to_str().ok())
        .unwrap_or("");
    let host_ok = host == format!("127.0.0.1:{port}") || host == format!("localhost:{port}");
    let given = headers
        .get(header::AUTHORIZATION)
        .map_or(&[][..], HeaderValue::as_bytes);
    let token_ok: bool = given.ct_eq(&st.expected).into();
    if !(host_ok && token_ok) {
        return fail(StatusCode::UNAUTHORIZED, "unauthorized", "Not authorized");
    }
    let _busy = st.busy();
    next.run(request).await
}

#[derive(Serialize)]
struct WorkspaceInfo {
    id: String,
    name: String,
    latest: u64,
}

async fn info(State(st): State<Arc<Shared>>) -> Response {
    let workspaces = match st.log.lock().and_then(|s| {
        s.hub_workspaces()
            .map_err(|e| ws_sync::StoreError(e.to_string()))
    }) {
        Ok(w) => w,
        Err(e) => return server_error(&st, &e.to_string()),
    };
    Json(serde_json::json!({
        "version": st.version,
        "api": HUB_API,
        "sync": PROTOCOL_VERSION,
        "pid": std::process::id(),
        "connections": st.sockets.load(Ordering::Acquire),
        "workspaces": workspaces
            .into_iter()
            .map(|w| WorkspaceInfo { id: w.id, name: w.name, latest: w.latest })
            .collect::<Vec<_>>(),
    }))
    .into_response()
}

fn server_error(st: &Shared, what: &str) -> Response {
    st.say(&format!("request failed: {what}"));
    fail(StatusCode::INTERNAL_SERVER_ERROR, "error", "Hub error")
}

async fn add_workspace(State(st): State<Arc<Shared>>, body: Bytes) -> Response {
    let value: serde_json::Value = if body.is_empty() {
        serde_json::Value::Null
    } else {
        match serde_json::from_slice(&body) {
            Ok(v) => v,
            Err(_) => return fail(StatusCode::BAD_REQUEST, "invalid", "Bad JSON"),
        }
    };
    let id = value.get("id").and_then(|v| v.as_str()).unwrap_or("");
    if !valid_id(id, false) {
        return fail(StatusCode::BAD_REQUEST, "invalid", "Bad workspace id");
    }
    let name: String = value
        .get("name")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .chars()
        .take(200)
        .collect();
    let result = st.log.lock().and_then(|s| {
        let new = s
            .hub_ensure_workspace(id, &name)
            .map_err(|e| ws_sync::StoreError(e.to_string()))?;
        let latest = s
            .hub_latest(id)
            .map_err(|e| ws_sync::StoreError(e.to_string()))?;
        Ok((new, latest))
    });
    match result {
        Ok((new, latest)) => (
            if new {
                StatusCode::CREATED
            } else {
                StatusCode::OK
            },
            Json(serde_json::json!({ "id": id, "latest": latest })),
        )
            .into_response(),
        Err(e) => server_error(&st, &e.to_string()),
    }
}

async fn shutdown(State(st): State<Arc<Shared>>) -> Response {
    // Graceful: this response goes out before the server stops.
    st.close();
    Json(serde_json::json!({ "ok": true })).into_response()
}

// --- Sync ----------------------------------------------------------------------------------

enum Out {
    Data(Vec<u8>),
    Ping,
    Close(u16, String),
}

struct SocketPeer {
    out: mpsc::UnboundedSender<Out>,
    buffered: Arc<AtomicUsize>,
}

impl Peer for SocketPeer {
    fn send(&self, data: Vec<u8>) {
        let n = data.len();
        self.buffered.fetch_add(n, Ordering::AcqRel);
        if self.out.send(Out::Data(data)).is_err() {
            self.buffered.fetch_sub(n, Ordering::AcqRel);
        }
    }

    fn buffered(&self) -> usize {
        self.buffered.load(Ordering::Acquire)
    }

    fn close(&self, code: u16, reason: &str) {
        let _ = self.out.send(Out::Close(code, reason.to_owned()));
    }
}

async fn sync_socket(
    State(st): State<Arc<Shared>>,
    UrlPath(workspace): UrlPath<String>,
    upgrade: WebSocketUpgrade,
) -> Response {
    if !valid_id(&workspace, false) {
        return fail(StatusCode::NOT_FOUND, "not_found", "Not found");
    }
    if let Err(e) = st.log.lock().and_then(|s| {
        s.hub_ensure_workspace(&workspace, "")
            .map_err(|e| ws_sync::StoreError(e.to_string()))
    }) {
        return server_error(&st, &e.to_string());
    }
    upgrade
        .max_message_size(MAX_CLIENT_MESSAGE_BYTES)
        .max_frame_size(MAX_CLIENT_MESSAGE_BYTES)
        .on_upgrade(move |socket| run_socket(st, socket, workspace))
}

fn later(after: Duration) -> tokio::time::Instant {
    let now = tokio::time::Instant::now();
    now.checked_add(after).unwrap_or(now)
}

async fn run_socket(st: Arc<Shared>, socket: WebSocket, workspace: String) {
    st.sockets.fetch_add(1, Ordering::AcqRel);
    st.touch();
    let access = Access {
        user_id: Some(LOCAL_USER.into()),
        user_name: Some("This computer".into()),
        policy: Some(Arc::new(log::LocalPolicy {
            log: Arc::clone(&st.log),
            workspace: workspace.clone(),
        })),
        scopes: None,
        reconcile: None,
    };
    let active = Arc::clone(&st);
    serve_socket(&st.sync, socket, &workspace, access, move || active.touch()).await;
    st.sockets.fetch_sub(1, Ordering::AcqRel);
    st.touch();
}

/// Runs one sync socket against a [`SyncHub`] until it closes: binary frames in, the hub's
/// messages out (with its backpressure), a ping every 30 s, text frames refused. The local hub
/// uses it, and so can a server (the blind server in the tests does).
pub async fn serve_socket<S: LogStore>(
    sync: &SyncHub<S>,
    socket: WebSocket,
    workspace: &str,
    access: Access,
    on_message: impl Fn(),
) {
    let (mut sink, mut stream) = socket.split();
    let (out, mut queue) = mpsc::unbounded_channel();
    let buffered = Arc::new(AtomicUsize::new(0));
    let peer = Arc::new(SocketPeer {
        out: out.clone(),
        buffered: Arc::clone(&buffered),
    });
    let connection = sync.connect(workspace, peer, access);

    let mut writer = tokio::spawn(async move {
        while let Some(item) = queue.recv().await {
            match item {
                Out::Data(data) => {
                    let n = data.len();
                    let sent = sink.send(Message::Binary(data.into())).await;
                    buffered.fetch_sub(n, Ordering::AcqRel);
                    if sent.is_err() {
                        return;
                    }
                }
                Out::Ping => {
                    if sink.send(Message::Ping(Bytes::new())).await.is_err() {
                        return;
                    }
                }
                Out::Close(code, reason) => {
                    let frame = CloseFrame {
                        code,
                        reason: reason.into(),
                    };
                    let _ = sink.send(Message::Close(Some(frame))).await;
                    return;
                }
            }
        }
    });

    let mut alive = true;
    let mut ping = tokio::time::interval_at(later(PING), PING);
    let grace = tokio::time::sleep(Duration::from_secs(365 * 24 * 3600));
    tokio::pin!(grace);
    let mut writer_done = false;
    loop {
        tokio::select! {
            message = stream.next() => match message {
                Some(Ok(Message::Binary(data))) => {
                    on_message();
                    connection.receive(data.to_vec()).await;
                }
                Some(Ok(Message::Text(_))) => {
                    connection.close(close_code::PROTOCOL, "Binary messages only");
                }
                Some(Ok(Message::Pong(_))) => alive = true,
                Some(Ok(Message::Ping(_))) => {}
                Some(Ok(Message::Close(_)) | Err(_)) | None => break,
            },
            _ = ping.tick() => {
                if !alive {
                    break;
                }
                alive = false;
                let _ = out.send(Out::Ping);
            }
            _ = &mut writer, if !writer_done => {
                // We closed (or the socket broke): give the other side a moment to answer.
                writer_done = true;
                grace.as_mut().reset(later(CLOSE_GRACE));
            }
            _ = &mut grace => break,
        }
    }
    connection.socket_closed();
    if !writer_done {
        writer.abort();
    }
}

// --- Attachments ---------------------------------------------------------------------------

fn file_ids(workspace: &str, id: &str) -> Option<Response> {
    (!valid_id(workspace, false) || !valid_id(id, true))
        .then(|| fail(StatusCode::NOT_FOUND, "not_found", "Not found"))
}

fn file_headers(info: &ws_store::FileInfo) -> HeaderMap {
    let mut headers = HeaderMap::new();
    headers.insert(
        header::CONTENT_TYPE,
        HeaderValue::from_str(&info.mime)
            .unwrap_or(HeaderValue::from_static("application/octet-stream")),
    );
    headers.insert(header::CONTENT_LENGTH, HeaderValue::from(info.size));
    headers.insert(
        header::X_CONTENT_TYPE_OPTIONS,
        HeaderValue::from_static("nosniff"),
    );
    headers.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    if let Ok(name) =
        HeaderValue::from_str(&utf8_percent_encode(&info.name, NON_ALPHANUMERIC).to_string())
    {
        headers.insert("x-file-name", name);
    }
    headers
}

fn find_file(
    st: &Shared,
    workspace: &str,
    id: &str,
) -> Result<Option<ws_store::HubFile>, Response> {
    st.log
        .lock()
        .and_then(|s| {
            s.hub_file(workspace, id)
                .map_err(|e| ws_sync::StoreError(e.to_string()))
        })
        .map_err(|e| server_error(st, &e.to_string()))
}

async fn file_head(
    State(st): State<Arc<Shared>>,
    UrlPath((workspace, id)): UrlPath<(String, String)>,
) -> Response {
    if let Some(bad) = file_ids(&workspace, &id) {
        return bad;
    }
    match find_file(&st, &workspace, &id) {
        Ok(Some(file)) => (StatusCode::OK, file_headers(&file.info)).into_response(),
        Ok(None) => fail(StatusCode::NOT_FOUND, "not_found", "No such file"),
        Err(response) => response,
    }
}

/// Decrypted bytes on their way out of a blocking task.
struct ChannelWriter(mpsc::Sender<Result<Bytes, io::Error>>);

impl Write for ChannelWriter {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        self.0
            .blocking_send(Ok(Bytes::copy_from_slice(buf)))
            .map_err(|_| io::Error::new(io::ErrorKind::BrokenPipe, "the download stopped"))?;
        Ok(buf.len())
    }

    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

async fn file_get(
    State(st): State<Arc<Shared>>,
    UrlPath((workspace, id)): UrlPath<(String, String)>,
) -> Response {
    if let Some(bad) = file_ids(&workspace, &id) {
        return bad;
    }
    let file = match find_file(&st, &workspace, &id) {
        Ok(Some(file)) => file,
        Ok(None) => return fail(StatusCode::NOT_FOUND, "not_found", "No such file"),
        Err(response) => return response,
    };
    let open = match st.log.lock().and_then(|s| {
        s.hub_open_file(&workspace, &id)
            .map_err(|e| ws_sync::StoreError(e.to_string()))
    }) {
        Ok(open) => open,
        Err(e) => return server_error(&st, &e.to_string()),
    };
    let (tx, rx) = mpsc::channel::<Result<Bytes, io::Error>>(8);
    // Still in use until the last byte is out.
    let busy = st.busy();
    let reader = Arc::clone(&st);
    tokio::task::spawn_blocking(move || {
        let mut out = io::BufWriter::with_capacity(64 * 1024, ChannelWriter(tx.clone()));
        let read = open.read_to(&mut out).map(|_| ());
        let flushed = read.and_then(|()| out.flush().map_err(ws_store::Error::Io));
        if let Err(e) = flushed {
            // Cut the response short: with its length sent first, the app sees it's broken.
            reader.say(&format!("file read failed: {e}"));
            let _ = tx.blocking_send(Err(io::Error::other("the file is damaged")));
        }
        drop(busy);
    });
    let body = futures_util::stream::unfold(rx, |mut rx| async move {
        rx.recv().await.map(|item| (item, rx))
    });
    (
        StatusCode::OK,
        file_headers(&file.info),
        Body::from_stream(body),
    )
        .into_response()
}

/// Uploaded bytes on their way into a blocking task. `Err`: the upload failed, so whatever
/// was read must not be kept.
struct ChannelReader {
    rx: mpsc::Receiver<Result<Bytes, ()>>,
    buf: Bytes,
}

impl Read for ChannelReader {
    fn read(&mut self, out: &mut [u8]) -> io::Result<usize> {
        while self.buf.is_empty() {
            match self.rx.blocking_recv() {
                Some(Ok(chunk)) => self.buf = chunk,
                Some(Err(())) => return Err(io::Error::other("the upload failed")),
                None => return Ok(0),
            }
        }
        let n = out.len().min(self.buf.len());
        let chunk = self.buf.split_to(n);
        out.get_mut(..n)
            .ok_or_else(|| io::Error::other("bad length"))?
            .copy_from_slice(&chunk);
        Ok(n)
    }
}

async fn file_put(
    State(st): State<Arc<Shared>>,
    UrlPath((workspace, id)): UrlPath<(String, String)>,
    headers: HeaderMap,
    body: Body,
) -> Response {
    if let Some(bad) = file_ids(&workspace, &id) {
        return bad;
    }
    let dir = match st.log.lock().and_then(|s| {
        let known = s
            .hub_has_workspace(&workspace)
            .map_err(|e| ws_sync::StoreError(e.to_string()))?;
        Ok(known.then(|| s.dir().to_owned()))
    }) {
        Ok(Some(dir)) => dir,
        Ok(None) => {
            return fail(
                StatusCode::NOT_FOUND,
                "not_found",
                "No such workspace on this hub",
            );
        }
        Err(e) => return server_error(&st, &e.to_string()),
    };
    let name = headers
        .get("x-file-name")
        .and_then(|v| v.to_str().ok())
        .and_then(|v| percent_decode_str(v).decode_utf8().ok())
        .map(|v| v.chars().take(500).collect::<String>())
        .filter(|v| !v.is_empty())
        .unwrap_or_else(|| "Untitled".into());
    let mime: String = headers
        .get("x-file-mime")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("application/octet-stream")
        .chars()
        .take(200)
        .collect();

    // Encrypt while it arrives, off the async threads and without the store's lock.
    let (tx, rx) = mpsc::channel::<Result<Bytes, ()>>(8);
    let sealing = tokio::task::spawn_blocking(move || {
        seal_file(
            &dir,
            ChannelReader {
                rx,
                buf: Bytes::new(),
            },
        )
    });
    let mut stream = body.into_data_stream();
    let mut size: u64 = 0;
    let mut too_large = false;
    let mut broken = false;
    while let Some(chunk) = stream.next().await {
        match chunk {
            Ok(chunk) => {
                size = size.saturating_add(u64::try_from(chunk.len()).unwrap_or(u64::MAX));
                if size > MAX_FILE_BYTES {
                    too_large = true;
                    let _ = tx.send(Err(())).await;
                    break;
                }
                if tx.send(Ok(chunk)).await.is_err() {
                    break;
                }
            }
            Err(_) => {
                broken = true;
                let _ = tx.send(Err(())).await;
                break;
            }
        }
    }
    drop(tx);
    let sealed = sealing.await;
    if too_large {
        return fail(StatusCode::PAYLOAD_TOO_LARGE, "too_large", "File too large");
    }
    if broken {
        return fail(StatusCode::BAD_REQUEST, "invalid", "The upload broke off");
    }
    let sealed = match sealed {
        Ok(Ok(sealed)) => sealed,
        Ok(Err(e)) => return server_error(&st, &e.to_string()),
        Err(e) => return server_error(&st, &e.to_string()),
    };
    let added = st.log.lock().and_then(|mut s| {
        s.hub_add_file(&workspace, &id, &name, &mime, sealed, false)
            .map_err(|e| ws_sync::StoreError(e.to_string()))
    });
    match added {
        Ok(_) => (StatusCode::CREATED, Json(serde_json::json!({ "ok": true }))).into_response(),
        Err(e) => server_error(&st, &e.to_string()),
    }
}
