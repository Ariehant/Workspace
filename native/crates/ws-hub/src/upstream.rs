//! "Sync now" with a server that never sees plaintext.
//!
//! The hub connects to the server as a replica (sync protocol v8, as main's hub does), but
//! every update it pushes is sealed first (`ws_crypto::update::seal`: encrypted under the
//! doc's scope key, signed by this device), and every update it receives is opened before it
//! goes into the local log. The server stores and relays opaque bytes, and checks only what
//! it can without keys (signatures, membership, epochs: see `ws_sync::blind`).
//!
//! What comes back from the server is treated as hostile: a sealed update that doesn't open
//! (forged, or for an epoch this device has no key for) is skipped and counted, and opened
//! plaintext must still pass the Yjs validator before `yrs` or the local log see it.
//!
//! Not here yet: TLS (only a server on this computer is allowed, so the token never crosses
//! a network in the clear), a live link that stays open, and attachments.

use std::{fmt, sync::Arc, time::Duration};

use futures_util::{SinkExt, StreamExt};
use tokio_tungstenite::{
    MaybeTlsStream, WebSocketStream,
    tungstenite::{Message, client::IntoClientRequest, protocol::WebSocketConfig},
};
use ws_crypto::{DeviceKeys, Keyring, update};
use ws_proto::{
    ClientMessage, MAX_PUSH_ITEMS, PROTOCOL_VERSION, PushItem, ServerMessage, SyncMode,
    decode_server, encode_client,
};
use ws_store::FROM_SERVER;
use ws_sync::{Codec, SyncHub, YjsCodec};

use crate::StoreLog;

/// How long the server may stay silent before the sync is given up.
const SILENCE: Duration = Duration::from_secs(30);
/// Largest message accepted from the server (an `updates` batch is about 4 MiB).
const MAX_SERVER_MESSAGE: usize = 64 * 1024 * 1024;

/// This device's end-to-end keys.
pub struct E2eIdentity {
    pub device: DeviceKeys,
    pub keys: Keyring,
    /// The scope for docs no app named one for.
    pub default_scope: String,
}

impl fmt::Debug for E2eIdentity {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("E2eIdentity")
            .field("default_scope", &self.default_scope)
            .finish_non_exhaustive()
    }
}

/// The server a workspace syncs with.
#[derive(Clone)]
pub struct UpstreamLink {
    /// `http://127.0.0.1:PORT` (or `localhost`, `[::1]`).
    pub server: String,
    pub token: String,
    pub device_id: String,
}

impl fmt::Debug for UpstreamLink {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("UpstreamLink")
            .field("server", &self.server)
            .field("device_id", &self.device_id)
            .finish_non_exhaustive()
    }
}

/// What one sync did.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct SyncSummary {
    /// Updates from the server written to the local log.
    pub received: usize,
    /// Sealed updates from the server that didn't open, or opened to something that isn't a
    /// valid Yjs update.
    pub unreadable: usize,
    /// Local rows the server stored.
    pub pushed: usize,
    /// Local rows the server refused (not sent again).
    pub refused: usize,
}

#[derive(Debug)]
pub enum UpstreamError {
    /// The server address isn't allowed (why).
    Insecure(&'static str),
    Connect(String),
    /// The server broke the protocol, or went silent.
    Protocol(String),
    /// The server closed the link (code, reason).
    Closed(u16, String),
    /// No key for this scope: the device can't seal for it.
    NoKey(String),
    Store(String),
}

impl fmt::Display for UpstreamError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            UpstreamError::Insecure(why) => f.write_str(why),
            UpstreamError::Connect(e) => write!(f, "can't reach the server: {e}"),
            UpstreamError::Protocol(e) => write!(f, "the server broke the protocol: {e}"),
            UpstreamError::Closed(code, reason) => {
                write!(f, "the server closed ({code}): {reason}")
            }
            UpstreamError::NoKey(scope) => write!(f, "no key for scope {scope}"),
            UpstreamError::Store(e) => write!(f, "store: {e}"),
        }
    }
}

impl std::error::Error for UpstreamError {}

fn store_err(e: impl fmt::Display) -> UpstreamError {
    UpstreamError::Store(e.to_string())
}

/// The socket URL for a server address, if it's one the token may be sent to in the clear.
fn socket_url(server: &str, workspace: &str) -> Result<String, UpstreamError> {
    if server.starts_with("https://") {
        return Err(UpstreamError::Insecure(
            "TLS isn't built into this hub yet: only a server on this computer",
        ));
    }
    let rest = server
        .strip_prefix("http://")
        .ok_or(UpstreamError::Insecure(
            "the server must be an http:// address",
        ))?;
    let authority = rest.split('/').next().unwrap_or("");
    let host = match authority.rsplit_once(':') {
        Some((host, port)) if !port.is_empty() && port.bytes().all(|b| b.is_ascii_digit()) => host,
        _ => authority,
    };
    if !matches!(host, "127.0.0.1" | "localhost" | "[::1]") {
        return Err(UpstreamError::Insecure(
            "the token would cross the network unencrypted: only a server on this computer",
        ));
    }
    Ok(format!("ws://{authority}/api/sync/{workspace}"))
}

type Socket = WebSocketStream<MaybeTlsStream<tokio::net::TcpStream>>;

async fn next(socket: &mut Socket) -> Result<ServerMessage, UpstreamError> {
    loop {
        let message = tokio::time::timeout(SILENCE, socket.next())
            .await
            .map_err(|_| UpstreamError::Protocol("no answer".into()))?;
        match message {
            Some(Ok(Message::Binary(data))) => {
                return decode_server(&data).map_err(|e| UpstreamError::Protocol(format!("{e:?}")));
            }
            Some(Ok(Message::Close(frame))) => {
                return Err(match frame {
                    Some(f) => UpstreamError::Closed(u16::from(f.code), f.reason.to_string()),
                    None => UpstreamError::Closed(1005, String::new()),
                });
            }
            Some(Ok(Message::Text(_))) => {
                return Err(UpstreamError::Protocol("a text message".into()));
            }
            Some(Ok(_)) => {}
            Some(Err(e)) => return Err(UpstreamError::Connect(e.to_string())),
            None => return Err(UpstreamError::Closed(1006, String::new())),
        }
    }
}

async fn send(socket: &mut Socket, message: &ClientMessage) -> Result<(), UpstreamError> {
    socket
        .send(Message::Binary(encode_client(message).into()))
        .await
        .map_err(|e| UpstreamError::Connect(e.to_string()))
}

struct Run<'a> {
    log: &'a Arc<StoreLog>,
    sync: &'a SyncHub<StoreLog>,
    workspace: &'a str,
    me: &'a E2eIdentity,
    summary: SyncSummary,
}

impl Run<'_> {
    /// Opens a batch from the server and writes what's readable to the local log (sending it
    /// to the apps here), then moves the cursor.
    async fn receive(
        &mut self,
        cursor: Option<u64>,
        items: &[ws_proto::DocUpdate],
    ) -> Result<(), UpstreamError> {
        let mut rows = Vec::new();
        for item in items {
            let Ok(parts) = update::unbundle(&item.update) else {
                self.summary.unreadable = self.summary.unreadable.saturating_add(1);
                continue;
            };
            let mut plain = Vec::new();
            for part in parts {
                match update::open(&self.me.keys, self.workspace, &item.doc_id, part) {
                    Ok(opened) if YjsCodec.check(&opened.update) => plain.push(opened.update),
                    _ => self.summary.unreadable = self.summary.unreadable.saturating_add(1),
                }
            }
            let merged = match plain.len() {
                0 => continue,
                1 => plain.pop(),
                _ => {
                    let refs: Vec<&[u8]> = plain.iter().map(Vec::as_slice).collect();
                    YjsCodec.merge(&refs)
                }
            };
            match merged {
                Some(update) => rows.push((item.doc_id.clone(), update)),
                None => self.summary.unreadable = self.summary.unreadable.saturating_add(1),
            }
        }
        if !rows.is_empty() {
            self.summary.received = self.summary.received.saturating_add(rows.len());
            self.sync
                .append_as(self.workspace, rows, FROM_SERVER, None)
                .await
                .map_err(store_err)?;
        }
        if let Some(cursor) = cursor {
            let log = Arc::clone(self.log);
            let workspace = self.workspace.to_owned();
            tokio::task::spawn_blocking(move || {
                log.lock()
                    .map_err(store_err)?
                    .hub_set_upstream_cursor(&workspace, cursor)
                    .map_err(store_err)
            })
            .await
            .map_err(store_err)??;
        }
        Ok(())
    }

    /// The next batch of local rows the server doesn't have, sealed.
    fn sealed_batch(&self) -> Result<(Vec<PushItem>, u64), UpstreamError> {
        let store = self.log.lock().map_err(store_err)?;
        let limit = usize::try_from(MAX_PUSH_ITEMS).unwrap_or(500);
        let rows = store.hub_unsent(self.workspace, limit).map_err(store_err)?;
        let mut items = Vec::with_capacity(rows.len());
        let mut last = 0;
        for row in rows {
            let scope = store
                .hub_doc_scope(self.workspace, &row.doc_id)
                .map_err(store_err)?
                .unwrap_or_else(|| self.me.default_scope.clone());
            let key = self
                .me
                .keys
                .current(&scope)
                .ok_or_else(|| UpstreamError::NoKey(scope.clone()))?;
            let sealed = update::seal(&self.me.device, key, self.workspace, &row.doc_id, &row.data)
                .map_err(|e| UpstreamError::Protocol(format!("can't seal: {e}")))?;
            last = row.seq;
            items.push(PushItem {
                local_id: row.seq,
                doc_id: row.doc_id,
                update: sealed,
                scope: Some(scope),
            });
        }
        Ok((items, last))
    }
}

/// One "Sync now": catch up from the server, then push everything made here, sealed.
pub async fn sync_once(
    log: &Arc<StoreLog>,
    sync: &SyncHub<StoreLog>,
    workspace: &str,
    link: &UpstreamLink,
    me: &E2eIdentity,
) -> Result<SyncSummary, UpstreamError> {
    let url = socket_url(&link.server, workspace)?;
    let cursor = {
        let mut store = log.lock().map_err(store_err)?;
        store
            .hub_ensure_workspace(workspace, "")
            .map_err(store_err)?;
        store
            .hub_set_upstream(workspace, Some(&link.server))
            .map_err(store_err)?;
        store.hub_upstream(workspace).map_err(store_err)?.cursor
    };

    let mut request = url
        .into_client_request()
        .map_err(|e| UpstreamError::Connect(e.to_string()))?;
    let auth = format!("Bearer {}", link.token)
        .parse()
        .map_err(|_| UpstreamError::Insecure("the token can't go in a header"))?;
    request.headers_mut().insert("Authorization", auth);
    let config = WebSocketConfig::default()
        .max_message_size(Some(MAX_SERVER_MESSAGE))
        .max_frame_size(Some(MAX_SERVER_MESSAGE));
    let (mut socket, _) =
        tokio_tungstenite::connect_async_with_config(request, Some(config), false)
            .await
            .map_err(|e| UpstreamError::Connect(e.to_string()))?;

    let mut run = Run {
        log,
        sync,
        workspace,
        me,
        summary: SyncSummary::default(),
    };
    send(
        &mut socket,
        &ClientMessage::Hello {
            protocol: PROTOCOL_VERSION,
            mode: SyncMode::Replica,
            cursor,
            device_id: link.device_id.clone(),
            known: vec![],
        },
    )
    .await?;

    // Catch up.
    loop {
        match next(&mut socket).await? {
            ServerMessage::Updates { cursor, items } => run.receive(Some(cursor), &items).await?,
            ServerMessage::Backfill { items } => run.receive(None, &items).await?,
            ServerMessage::CaughtUp { cursor } => {
                run.receive(Some(cursor), &[]).await?;
                break;
            }
            ServerMessage::Error { message, .. } => return Err(UpstreamError::Protocol(message)),
            _ => {}
        }
    }

    // Push, a batch at a time, until nothing is left.
    loop {
        let (items, last) = run.sealed_batch()?;
        if items.is_empty() {
            break;
        }
        send(&mut socket, &ClientMessage::Push { items }).await?;
        let acks = loop {
            match next(&mut socket).await? {
                ServerMessage::Ack { items } => break items,
                ServerMessage::Updates { cursor, items } => {
                    run.receive(Some(cursor), &items).await?;
                }
                ServerMessage::Error { message, .. } => {
                    return Err(UpstreamError::Protocol(message));
                }
                _ => {}
            }
        };
        for ack in &acks {
            if ack.denied {
                run.summary.refused = run.summary.refused.saturating_add(1);
            } else {
                run.summary.pushed = run.summary.pushed.saturating_add(1);
            }
        }
        // Refused rows aren't sent again: the server won't take them.
        let store = log.lock().map_err(store_err)?;
        store.hub_set_pushed(workspace, last).map_err(store_err)?;
    }

    {
        let store = log.lock().map_err(store_err)?;
        let now = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| i64::try_from(d.as_millis()).unwrap_or(i64::MAX))
            .unwrap_or(0);
        store.hub_set_synced(workspace, now).map_err(store_err)?;
    }
    let _ = socket.close(None).await;
    Ok(run.summary)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_loopback_servers_get_the_token() {
        for ok in [
            "http://127.0.0.1:8080",
            "http://localhost:3000/",
            "http://[::1]:9",
        ] {
            assert!(socket_url(ok, "w").is_ok(), "{ok}");
        }
        for bad in [
            "https://example.com",
            "http://example.com",
            "http://127.0.0.1.evil.com:80",
            "http://localhost@evil.com",
            "ftp://127.0.0.1",
            "127.0.0.1:80",
        ] {
            assert!(socket_url(bad, "w").is_err(), "{bad}");
        }
        assert_eq!(
            socket_url("http://127.0.0.1:5/x", "w").ok().as_deref(),
            Some("ws://127.0.0.1:5/api/sync/w")
        );
    }
}
