//! The Workspace sync protocol (version 8) in safe Rust.
//!
//! A port of `packages/sync/src/messages.ts` on the main branch: the same messages and the
//! same bytes (lib0 varints and length-prefixed UTF-8), with the same limits. The vectors in
//! `testdata/proto` are made by the TypeScript encoder and checked here both ways.
//!
//! Decoding is written for bytes from anyone:
//! - it never panics, and returns a [`ProtocolError`] instead;
//! - every length is checked against what's left before anything is copied;
//! - nothing is reserved from a count on the wire, so a claimed count of billions costs
//!   nothing until the bytes are really there.
//!
//! Where this decoder is stricter than lib0 it says so in [`ProtocolError::IntegerOutOfRange`].

#![forbid(unsafe_code)]

use core::fmt;

pub const PROTOCOL_VERSION: u64 = 9;
/// The oldest version a server still accepts (without encrypted scopes).
pub const OLDEST_PROTOCOL_VERSION: u64 = 8;
/// [`AccessScope::flags`]: the scope is end-to-end encrypted (its docs' updates are sealed).
pub const SCOPE_ENCRYPTED: u64 = 1;
const KNOWN_SCOPE_FLAGS: u64 = SCOPE_ENCRYPTED;

/// Largest message a client may send (the server's WebSocket limit).
pub const MAX_CLIENT_MESSAGE_BYTES: usize = 16 * 1024 * 1024;
/// Largest single update a client may push.
pub const MAX_UPDATE_BYTES: usize = 8 * 1024 * 1024;
/// Most updates in one push.
pub const MAX_PUSH_ITEMS: u64 = 500;
/// Doc ids are short identifiers ("workspace", uuids). Counted in UTF-16 units, like JS.
pub const MAX_DOC_ID_LENGTH: usize = 128;
const DEVICE_ID_LENGTH: usize = 128;
/// Largest awareness update a client may send.
pub const MAX_AWARENESS_BYTES: usize = 64 * 1024;
/// Largest notification the server sends (JSON), in UTF-16 units.
pub const MAX_NOTIFY_BYTES: usize = 64 * 1024;
/// A ping's nonce (the asker's) and ticket (the server's).
pub const MAX_PING_ID_LENGTH: usize = 64;
const MAX_NAME_LENGTH: usize = 200;
/// Most scopes in an access message (and in a hello's `known`, and a revoke).
pub const MAX_SCOPES: u64 = 10_000;
/// JS numbers are exact up to here; nothing larger is a valid integer on the wire.
pub const MAX_SAFE_INTEGER: u64 = (1 << 53) - 1;

// --- Messages -----------------------------------------------------------------------------

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SyncMode {
    Replica,
    Partial,
    Signal,
}

impl SyncMode {
    const ALL: [SyncMode; 3] = [SyncMode::Replica, SyncMode::Partial, SyncMode::Signal];
    fn wire(self) -> u64 {
        match self {
            SyncMode::Replica => 0,
            SyncMode::Partial => 1,
            SyncMode::Signal => 2,
        }
    }
    pub fn as_str(self) -> &'static str {
        match self {
            SyncMode::Replica => "replica",
            SyncMode::Partial => "partial",
            SyncMode::Signal => "signal",
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ScopeKind {
    Teamspace,
    Private,
    Shared,
}

impl ScopeKind {
    const ALL: [ScopeKind; 3] = [ScopeKind::Teamspace, ScopeKind::Private, ScopeKind::Shared];
    fn wire(self) -> u64 {
        match self {
            ScopeKind::Teamspace => 0,
            ScopeKind::Private => 1,
            ScopeKind::Shared => 2,
        }
    }
    pub fn as_str(self) -> &'static str {
        match self {
            ScopeKind::Teamspace => "teamspace",
            ScopeKind::Private => "private",
            ScopeKind::Shared => "shared",
        }
    }
}

/// What a connection's user may do in a scope.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ScopeRole {
    Full,
    Edit,
    Comment,
    View,
    /// A database's rows, not its properties or views (v5).
    Content,
    /// A database's "can create pages" (v6).
    Create,
}

impl ScopeRole {
    /// On the wire by index; new ones go at the end.
    const ALL: [ScopeRole; 6] = [
        ScopeRole::Full,
        ScopeRole::Edit,
        ScopeRole::Comment,
        ScopeRole::View,
        ScopeRole::Content,
        ScopeRole::Create,
    ];
    fn wire(self) -> u64 {
        match self {
            ScopeRole::Full => 0,
            ScopeRole::Edit => 1,
            ScopeRole::Comment => 2,
            ScopeRole::View => 3,
            ScopeRole::Content => 4,
            ScopeRole::Create => 5,
        }
    }
    pub fn as_str(self) -> &'static str {
        match self {
            ScopeRole::Full => "full",
            ScopeRole::Edit => "edit",
            ScopeRole::Comment => "comment",
            ScopeRole::View => "view",
            ScopeRole::Content => "content",
            ScopeRole::Create => "create",
        }
    }
}

#[derive(Clone, PartialEq, Eq)]
pub struct PushItem {
    /// The client's own id for the update (its outbox row), echoed in the ack.
    pub local_id: u64,
    pub doc_id: String,
    pub update: Vec<u8>,
    /// Where to place a doc the server hasn't seen yet. `Some("")` goes out as `None`.
    pub scope: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct AccessScope {
    pub id: String,
    pub kind: ScopeKind,
    pub name: String,
    /// The doc holding the scope's page tree.
    pub tree_doc: String,
    /// The scope a shared page was split from ("" for none).
    pub parent: String,
    pub role: ScopeRole,
    /// [`SCOPE_ENCRYPTED`], …; 0 from a version 8 server.
    pub flags: u64,
}

#[derive(Clone, PartialEq, Eq)]
pub struct DocUpdate {
    pub doc_id: String,
    pub update: Vec<u8>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct AckItem {
    pub local_id: u64,
    /// 0 for a denied item (not stored).
    pub seq: u64,
    pub denied: bool,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum ClientMessage {
    Hello {
        protocol: u64,
        mode: SyncMode,
        cursor: u64,
        device_id: String,
        /// Scopes a replica holds the docs of (from its last `access`).
        known: Vec<String>,
    },
    Push {
        items: Vec<PushItem>,
    },
    Open {
        doc_id: String,
    },
    Close {
        doc_id: String,
    },
    /// Presence: the client shows this doc.
    Watch {
        doc_id: String,
    },
    Unwatch {
        doc_id: String,
    },
    /// A y-protocols awareness update for a watched doc.
    Awareness {
        doc_id: String,
        update: Vec<u8>,
    },
    /// Who's there for this doc? `manual`: asked by hand.
    Ping {
        doc_id: String,
        nonce: String,
        manual: bool,
    },
    /// Here: the answer to a `Pinged`.
    Pong {
        ticket: String,
    },
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum ServerMessage {
    Updates {
        cursor: u64,
        items: Vec<DocUpdate>,
    },
    CaughtUp {
        cursor: u64,
    },
    Ack {
        items: Vec<AckItem>,
    },
    State {
        doc_id: String,
        update: Vec<u8>,
    },
    Refused {
        doc_id: String,
    },
    Access {
        scopes: Vec<AccessScope>,
    },
    Backfill {
        items: Vec<DocUpdate>,
    },
    /// `scopes`: whole scopes lost.
    Revoke {
        doc_ids: Vec<String>,
        scopes: Vec<String>,
    },
    Awareness {
        doc_id: String,
        update: Vec<u8>,
    },
    Notify {
        payload: String,
    },
    Pinged {
        doc_id: String,
        ticket: String,
        from_id: String,
        from_name: String,
        manual: bool,
    },
    Acked {
        nonce: String,
        user_id: String,
        name: String,
    },
    Error {
        code: String,
        message: String,
    },
}

// Updates can be megabytes: Debug shows their length, not their bytes.
impl fmt::Debug for PushItem {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("PushItem")
            .field("local_id", &self.local_id)
            .field("doc_id", &self.doc_id)
            .field("update", &format_args!("<{} bytes>", self.update.len()))
            .field("scope", &self.scope)
            .finish()
    }
}

impl fmt::Debug for DocUpdate {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("DocUpdate")
            .field("doc_id", &self.doc_id)
            .field("update", &format_args!("<{} bytes>", self.update.len()))
            .finish()
    }
}

/// WebSocket close codes the server uses.
pub mod close_code {
    pub const UNAUTHENTICATED: u16 = 4401;
    pub const FORBIDDEN: u16 = 4403;
    pub const PROTOCOL: u16 = 4400;
    pub const SLOW: u16 = 4408;
    pub const GOING_AWAY: u16 = 1001;
}

mod t {
    pub const HELLO: u64 = 1;
    pub const PUSH: u64 = 2;
    pub const OPEN: u64 = 3;
    pub const CLOSE: u64 = 4;
    pub const WATCH: u64 = 5;
    pub const UNWATCH: u64 = 6;
    pub const AWARENESS_IN: u64 = 7;
    pub const PING: u64 = 8;
    pub const PONG: u64 = 9;
    pub const UPDATES: u64 = 10;
    pub const CAUGHT_UP: u64 = 11;
    pub const ACK: u64 = 12;
    pub const STATE: u64 = 13;
    pub const ERROR: u64 = 14;
    pub const REFUSED: u64 = 15;
    pub const ACCESS: u64 = 16;
    pub const BACKFILL: u64 = 17;
    pub const REVOKE: u64 = 18;
    pub const AWARENESS_OUT: u64 = 19;
    pub const NOTIFY: u64 = 20;
    pub const PINGED: u64 = 21;
    pub const ACKED: u64 = 22;
    /// `access` with scope flags (version 9).
    pub const ACCESS_FLAGS: u64 = 23;
}

// --- Errors -------------------------------------------------------------------------------

/// Why bytes were refused. `Display` gives the same text as the TypeScript `ProtocolError`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum ProtocolError {
    Truncated,
    /// An integer past 2^53 − 1, or one spread over more than 8 bytes. lib0 turns some of
    /// these into inexact floats (and reports the rest as truncation); here none is accepted.
    IntegerOutOfRange,
    FieldTooLarge(u64),
    InvalidUtf8,
    StringTooLong,
    EmptyDocId,
    TrailingBytes,
    UnknownMode,
    TooManyScopes,
    BadPushSize,
    UnknownMessageType,
    UnknownKindOrRole,
    UnknownScopeFlags,
    /// A client message over [`MAX_CLIENT_MESSAGE_BYTES`] (the server's WebSocket limit).
    MessageTooLarge(usize),
}

impl ProtocolError {
    /// What the TypeScript decoder says for the same bytes (it reports any varint failure
    /// as truncation).
    pub fn ts_message(&self) -> String {
        match self {
            ProtocolError::IntegerOutOfRange => ProtocolError::Truncated.to_string(),
            other => other.to_string(),
        }
    }
}

impl fmt::Display for ProtocolError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            ProtocolError::Truncated => f.write_str("Truncated message"),
            ProtocolError::IntegerOutOfRange => f.write_str("Integer out of range"),
            ProtocolError::FieldTooLarge(n) => write!(f, "Field of {n} bytes is too large"),
            ProtocolError::InvalidUtf8 => f.write_str("Invalid UTF-8"),
            ProtocolError::StringTooLong => f.write_str("String too long"),
            ProtocolError::EmptyDocId => f.write_str("Empty doc id"),
            ProtocolError::TrailingBytes => f.write_str("Trailing bytes"),
            ProtocolError::UnknownMode => f.write_str("Unknown mode"),
            ProtocolError::TooManyScopes => f.write_str("Too many scopes"),
            ProtocolError::BadPushSize => f.write_str("Bad push size"),
            ProtocolError::UnknownMessageType => f.write_str("Unknown message type"),
            ProtocolError::UnknownKindOrRole => f.write_str("Unknown scope kind or role"),
            ProtocolError::UnknownScopeFlags => f.write_str("Unknown scope flags"),
            ProtocolError::MessageTooLarge(n) => write!(f, "Message of {n} bytes is too large"),
        }
    }
}

impl std::error::Error for ProtocolError {}

pub type Result<T> = core::result::Result<T, ProtocolError>;

// --- Encoding -----------------------------------------------------------------------------

struct Writer(Vec<u8>);

impl Writer {
    fn new() -> Self {
        Writer(Vec::new())
    }
    /// lib0 `writeVarUint`: 7 bits a byte, low first, high bit set on all but the last.
    fn uint(&mut self, mut n: u64) {
        while n > 0x7f {
            self.0.push(0x80 | (n & 0x7f) as u8);
            n >>= 7;
        }
        self.0.push(n as u8);
    }
    fn bytes(&mut self, b: &[u8]) {
        self.uint(b.len() as u64);
        self.0.extend_from_slice(b);
    }
    fn string(&mut self, s: &str) {
        self.bytes(s.as_bytes());
    }
    fn flag(&mut self, b: bool) {
        self.uint(u64::from(b));
    }
}

/// Encodes a client message. Integers above [`MAX_SAFE_INTEGER`] are written as given, but
/// no decoder (this one or the TypeScript one) accepts them back.
pub fn encode_client(message: &ClientMessage) -> Vec<u8> {
    let mut w = Writer::new();
    match message {
        ClientMessage::Hello {
            protocol,
            mode,
            cursor,
            device_id,
            known,
        } => {
            w.uint(t::HELLO);
            w.uint(*protocol);
            w.uint(mode.wire());
            w.uint(*cursor);
            w.string(device_id);
            w.uint(known.len() as u64);
            for id in known {
                w.string(id);
            }
        }
        ClientMessage::Push { items } => {
            w.uint(t::PUSH);
            w.uint(items.len() as u64);
            for item in items {
                w.uint(item.local_id);
                w.string(&item.doc_id);
                w.bytes(&item.update);
                w.string(item.scope.as_deref().unwrap_or(""));
            }
        }
        ClientMessage::Open { doc_id } => {
            w.uint(t::OPEN);
            w.string(doc_id);
        }
        ClientMessage::Close { doc_id } => {
            w.uint(t::CLOSE);
            w.string(doc_id);
        }
        ClientMessage::Watch { doc_id } => {
            w.uint(t::WATCH);
            w.string(doc_id);
        }
        ClientMessage::Unwatch { doc_id } => {
            w.uint(t::UNWATCH);
            w.string(doc_id);
        }
        ClientMessage::Awareness { doc_id, update } => {
            w.uint(t::AWARENESS_IN);
            w.string(doc_id);
            w.bytes(update);
        }
        ClientMessage::Ping {
            doc_id,
            nonce,
            manual,
        } => {
            w.uint(t::PING);
            w.string(doc_id);
            w.string(nonce);
            w.flag(*manual);
        }
        ClientMessage::Pong { ticket } => {
            w.uint(t::PONG);
            w.string(ticket);
        }
    }
    w.0
}

pub fn encode_server(message: &ServerMessage) -> Vec<u8> {
    let mut w = Writer::new();
    match message {
        ServerMessage::Updates { cursor, items } => {
            w.uint(t::UPDATES);
            w.uint(*cursor);
            w.uint(items.len() as u64);
            for item in items {
                w.string(&item.doc_id);
                w.bytes(&item.update);
            }
        }
        ServerMessage::CaughtUp { cursor } => {
            w.uint(t::CAUGHT_UP);
            w.uint(*cursor);
        }
        ServerMessage::Ack { items } => {
            w.uint(t::ACK);
            w.uint(items.len() as u64);
            for item in items {
                w.uint(item.local_id);
                w.uint(item.seq);
                w.flag(item.denied);
            }
        }
        ServerMessage::State { doc_id, update } => {
            w.uint(t::STATE);
            w.string(doc_id);
            w.bytes(update);
        }
        ServerMessage::Error { code, message } => {
            w.uint(t::ERROR);
            w.string(code);
            w.string(message);
        }
        ServerMessage::Refused { doc_id } => {
            w.uint(t::REFUSED);
            w.string(doc_id);
        }
        ServerMessage::Access { scopes } => {
            w.uint(t::ACCESS_FLAGS);
            w.uint(scopes.len() as u64);
            for s in scopes {
                w.string(&s.id);
                w.uint(s.kind.wire());
                w.string(&s.name);
                w.string(&s.tree_doc);
                w.string(&s.parent);
                w.uint(s.role.wire());
                w.uint(s.flags);
            }
        }
        ServerMessage::Backfill { items } => {
            w.uint(t::BACKFILL);
            w.uint(items.len() as u64);
            for item in items {
                w.string(&item.doc_id);
                w.bytes(&item.update);
            }
        }
        ServerMessage::Revoke { doc_ids, scopes } => {
            w.uint(t::REVOKE);
            w.uint(doc_ids.len() as u64);
            for id in doc_ids {
                w.string(id);
            }
            w.uint(scopes.len() as u64);
            for id in scopes {
                w.string(id);
            }
        }
        ServerMessage::Awareness { doc_id, update } => {
            w.uint(t::AWARENESS_OUT);
            w.string(doc_id);
            w.bytes(update);
        }
        ServerMessage::Notify { payload } => {
            w.uint(t::NOTIFY);
            w.string(payload);
        }
        ServerMessage::Pinged {
            doc_id,
            ticket,
            from_id,
            from_name,
            manual,
        } => {
            w.uint(t::PINGED);
            w.string(doc_id);
            w.string(ticket);
            w.string(from_id);
            w.string(from_name);
            w.flag(*manual);
        }
        ServerMessage::Acked {
            nonce,
            user_id,
            name,
        } => {
            w.uint(t::ACKED);
            w.string(nonce);
            w.string(user_id);
            w.string(name);
        }
    }
    w.0
}

// --- Decoding -----------------------------------------------------------------------------

/// Reads from a byte slice without ever indexing past it.
struct Reader<'a> {
    rest: &'a [u8],
}

/// "No limit" for server-sent fields (the TS decoder's `Number.MAX_SAFE_INTEGER`): the bytes
/// still have to be in the message.
const UNLIMITED: u64 = MAX_SAFE_INTEGER;

impl<'a> Reader<'a> {
    fn new(data: &'a [u8]) -> Self {
        Reader { rest: data }
    }

    fn byte(&mut self) -> Result<u8> {
        let (&b, rest) = self.rest.split_first().ok_or(ProtocolError::Truncated)?;
        self.rest = rest;
        Ok(b)
    }

    /// A lib0 varuint, at most 8 bytes and at most 2^53 − 1.
    fn uint(&mut self) -> Result<u64> {
        let mut n: u64 = 0;
        for shift in (0..56).step_by(7) {
            let b = self.byte()?;
            n |= u64::from(b & 0x7f) << shift;
            if b < 0x80 {
                return if n > MAX_SAFE_INTEGER {
                    Err(ProtocolError::IntegerOutOfRange)
                } else {
                    Ok(n)
                };
            }
        }
        // A 9th byte: lib0 would read on (and lose precision); the message is bad either way.
        match self.rest.is_empty() {
            true => Err(ProtocolError::Truncated),
            false => Err(ProtocolError::IntegerOutOfRange),
        }
    }

    fn flag(&mut self) -> Result<bool> {
        Ok(self.uint()? == 1)
    }

    fn take(&mut self, max: u64) -> Result<&'a [u8]> {
        let length = self.uint()?;
        if length > max {
            return Err(ProtocolError::FieldTooLarge(length));
        }
        let length = usize::try_from(length).map_err(|_| ProtocolError::Truncated)?;
        if length > self.rest.len() {
            return Err(ProtocolError::Truncated);
        }
        let (field, rest) = self.rest.split_at(length);
        self.rest = rest;
        Ok(field)
    }

    fn bytes(&mut self, max: usize) -> Result<Vec<u8>> {
        Ok(self.take(max as u64)?.to_vec())
    }

    /// UTF-8 of at most `max_chars` UTF-16 units (what JS `string.length` counts).
    fn string(&mut self, max_chars: usize) -> Result<String> {
        let raw = self.take((max_chars as u64).saturating_mul(4))?;
        let text = core::str::from_utf8(raw).map_err(|_| ProtocolError::InvalidUtf8)?;
        if text.encode_utf16().nth(max_chars).is_some() {
            return Err(ProtocolError::StringTooLong);
        }
        Ok(text.to_owned())
    }

    fn doc_id(&mut self) -> Result<String> {
        let id = self.string(MAX_DOC_ID_LENGTH)?;
        if id.is_empty() {
            return Err(ProtocolError::EmptyDocId);
        }
        Ok(id)
    }

    fn end(&self) -> Result<()> {
        match self.rest.is_empty() {
            true => Ok(()),
            false => Err(ProtocolError::TrailingBytes),
        }
    }
}

/// Decodes what a client sent. Everything is checked: the other side may be anyone.
pub fn decode_client(data: &[u8]) -> Result<ClientMessage> {
    if data.len() > MAX_CLIENT_MESSAGE_BYTES {
        return Err(ProtocolError::MessageTooLarge(data.len()));
    }
    let mut r = Reader::new(data);
    let message = match r.uint()? {
        t::HELLO => {
            let protocol = r.uint()?;
            let mode = usize::try_from(r.uint()?)
                .ok()
                .and_then(|i| SyncMode::ALL.get(i).copied())
                .ok_or(ProtocolError::UnknownMode)?;
            let cursor = r.uint()?;
            let device_id = r.string(DEVICE_ID_LENGTH)?;
            let count = r.uint()?;
            if count > MAX_SCOPES {
                return Err(ProtocolError::TooManyScopes);
            }
            let mut known = Vec::new();
            for _ in 0..count {
                known.push(r.string(MAX_DOC_ID_LENGTH)?);
            }
            ClientMessage::Hello {
                protocol,
                mode,
                cursor,
                device_id,
                known,
            }
        }
        t::PUSH => {
            let count = r.uint()?;
            if count == 0 || count > MAX_PUSH_ITEMS {
                return Err(ProtocolError::BadPushSize);
            }
            let mut items = Vec::new();
            for _ in 0..count {
                let local_id = r.uint()?;
                let doc_id = r.doc_id()?;
                let update = r.bytes(MAX_UPDATE_BYTES)?;
                let scope = r.string(MAX_DOC_ID_LENGTH)?;
                items.push(PushItem {
                    local_id,
                    doc_id,
                    update,
                    scope: (!scope.is_empty()).then_some(scope),
                });
            }
            ClientMessage::Push { items }
        }
        t::OPEN => ClientMessage::Open {
            doc_id: r.doc_id()?,
        },
        t::CLOSE => ClientMessage::Close {
            doc_id: r.doc_id()?,
        },
        t::WATCH => ClientMessage::Watch {
            doc_id: r.doc_id()?,
        },
        t::UNWATCH => ClientMessage::Unwatch {
            doc_id: r.doc_id()?,
        },
        t::AWARENESS_IN => ClientMessage::Awareness {
            doc_id: r.doc_id()?,
            update: r.bytes(MAX_AWARENESS_BYTES)?,
        },
        t::PING => ClientMessage::Ping {
            doc_id: r.doc_id()?,
            nonce: r.string(MAX_PING_ID_LENGTH)?,
            manual: r.flag()?,
        },
        t::PONG => ClientMessage::Pong {
            ticket: r.string(MAX_PING_ID_LENGTH)?,
        },
        _ => return Err(ProtocolError::UnknownMessageType),
    };
    r.end()?;
    Ok(message)
}

fn doc_updates(r: &mut Reader<'_>) -> Result<Vec<DocUpdate>> {
    let count = r.uint()?;
    let mut items = Vec::new();
    for _ in 0..count {
        items.push(DocUpdate {
            doc_id: r.doc_id()?,
            update: r.take(UNLIMITED)?.to_vec(),
        });
    }
    Ok(items)
}

/// Decodes what a server sent.
pub fn decode_server(data: &[u8]) -> Result<ServerMessage> {
    let mut r = Reader::new(data);
    let tag = r.uint()?;
    let message = match tag {
        t::UPDATES => {
            let cursor = r.uint()?;
            ServerMessage::Updates {
                cursor,
                items: doc_updates(&mut r)?,
            }
        }
        t::CAUGHT_UP => ServerMessage::CaughtUp { cursor: r.uint()? },
        t::ACK => {
            let count = r.uint()?;
            let mut items = Vec::new();
            for _ in 0..count {
                items.push(AckItem {
                    local_id: r.uint()?,
                    seq: r.uint()?,
                    denied: r.flag()?,
                });
            }
            ServerMessage::Ack { items }
        }
        t::STATE => ServerMessage::State {
            doc_id: r.doc_id()?,
            update: r.take(UNLIMITED)?.to_vec(),
        },
        t::ERROR => ServerMessage::Error {
            code: r.string(64)?,
            message: r.string(1000)?,
        },
        t::REFUSED => ServerMessage::Refused {
            doc_id: r.doc_id()?,
        },
        t::ACCESS | t::ACCESS_FLAGS => {
            let with_flags = tag == t::ACCESS_FLAGS;
            let count = r.uint()?;
            if count > MAX_SCOPES {
                return Err(ProtocolError::TooManyScopes);
            }
            let mut scopes = Vec::new();
            for _ in 0..count {
                // Read in the TS order, so the first error found is the same one.
                let id = r.string(MAX_DOC_ID_LENGTH)?;
                let kind = r.uint()?;
                let name = r.string(1000)?;
                let tree_doc = r.doc_id()?;
                let parent = r.string(MAX_DOC_ID_LENGTH)?;
                let role = r.uint()?;
                let kind = usize::try_from(kind)
                    .ok()
                    .and_then(|i| ScopeKind::ALL.get(i).copied());
                let role = usize::try_from(role)
                    .ok()
                    .and_then(|i| ScopeRole::ALL.get(i).copied());
                let (Some(kind), Some(role)) = (kind, role) else {
                    return Err(ProtocolError::UnknownKindOrRole);
                };
                let flags = if with_flags { r.uint()? } else { 0 };
                if flags & !KNOWN_SCOPE_FLAGS != 0 {
                    return Err(ProtocolError::UnknownScopeFlags);
                }
                scopes.push(AccessScope {
                    id,
                    kind,
                    name,
                    tree_doc,
                    parent,
                    role,
                    flags,
                });
            }
            ServerMessage::Access { scopes }
        }
        t::BACKFILL => ServerMessage::Backfill {
            items: doc_updates(&mut r)?,
        },
        t::REVOKE => {
            let count = r.uint()?;
            let mut doc_ids = Vec::new();
            for _ in 0..count {
                doc_ids.push(r.doc_id()?);
            }
            let scope_count = r.uint()?;
            if scope_count > MAX_SCOPES {
                return Err(ProtocolError::TooManyScopes);
            }
            let mut scopes = Vec::new();
            for _ in 0..scope_count {
                scopes.push(r.string(MAX_DOC_ID_LENGTH)?);
            }
            ServerMessage::Revoke { doc_ids, scopes }
        }
        t::AWARENESS_OUT => ServerMessage::Awareness {
            doc_id: r.doc_id()?,
            update: r.take(UNLIMITED)?.to_vec(),
        },
        t::NOTIFY => ServerMessage::Notify {
            payload: r.string(MAX_NOTIFY_BYTES)?,
        },
        t::PINGED => ServerMessage::Pinged {
            doc_id: r.doc_id()?,
            ticket: r.string(MAX_PING_ID_LENGTH)?,
            from_id: r.string(MAX_DOC_ID_LENGTH)?,
            from_name: r.string(MAX_NAME_LENGTH)?,
            manual: r.flag()?,
        },
        t::ACKED => ServerMessage::Acked {
            nonce: r.string(MAX_PING_ID_LENGTH)?,
            user_id: r.string(MAX_DOC_ID_LENGTH)?,
            name: r.string(MAX_NAME_LENGTH)?,
        },
        _ => return Err(ProtocolError::UnknownMessageType),
    };
    r.end()?;
    Ok(message)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn varuint_matches_lib0_lengths() {
        for (n, len) in [
            (0u64, 1usize),
            (127, 1),
            (128, 2),
            (16383, 2),
            (16384, 3),
            (MAX_SAFE_INTEGER, 8),
        ] {
            let mut w = Writer::new();
            w.uint(n);
            assert_eq!(w.0.len(), len, "{n}");
            assert_eq!(Reader::new(&w.0).uint(), Ok(n));
        }
    }

    #[test]
    fn rejects_integers_past_2_pow_53() {
        let mut w = Writer::new();
        w.uint(MAX_SAFE_INTEGER + 1);
        assert_eq!(
            Reader::new(&w.0).uint(),
            Err(ProtocolError::IntegerOutOfRange)
        );
        // Zero padding past 8 bytes: lib0 accepts it, this doesn't.
        let padded = [0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x00];
        assert_eq!(
            Reader::new(&padded).uint(),
            Err(ProtocolError::IntegerOutOfRange)
        );
    }

    #[test]
    fn a_huge_claimed_count_costs_nothing() {
        // updates with a claimed count of 2^53 − 1 items and no bytes for them.
        let mut w = Writer::new();
        w.uint(t::UPDATES);
        w.uint(0);
        w.uint(MAX_SAFE_INTEGER);
        assert_eq!(decode_server(&w.0), Err(ProtocolError::Truncated));
    }

    #[test]
    fn client_messages_have_a_size_cap() {
        let big = vec![0u8; MAX_CLIENT_MESSAGE_BYTES + 1];
        assert_eq!(
            decode_client(&big),
            Err(ProtocolError::MessageTooLarge(MAX_CLIENT_MESSAGE_BYTES + 1))
        );
    }

    #[test]
    fn debug_hides_update_bytes() {
        let item = DocUpdate {
            doc_id: "d".into(),
            update: vec![7; 1000],
        };
        assert_eq!(
            format!("{item:?}"),
            r#"DocUpdate { doc_id: "d", update: <1000 bytes> }"#
        );
    }
}
