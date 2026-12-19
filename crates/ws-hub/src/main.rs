//! `ws-hub`: runs the local hub until it's idle or told to stop.
//!
//! ```text
//! ws-hub [--dir DIR] [--port N] [--idle-secs N] [--version V]
//! ```
//!
//! The machine secret that unlocks the store (64 hex characters, from the OS keyring via the
//! app) comes on the first line of stdin, never on the command line or in the environment,
//! where other programs could read it. A new store is made with it if there's none.
//!
//! `DIR` defaults to `WORKSPACE_HUB_DIR`, else `$XDG_DATA_HOME/workspace-hub`,
//! `~/.local/share/workspace-hub` or `%APPDATA%\workspace-hub`, as on main.

use std::{path::PathBuf, process::ExitCode, sync::Arc, time::Duration};

use tokio::io::AsyncBufReadExt;
use ws_hub::{HubOptions, start};
use ws_store::{Store, Unlock};

fn default_dir() -> Option<PathBuf> {
    if let Some(dir) = std::env::var_os("WORKSPACE_HUB_DIR") {
        return Some(dir.into());
    }
    if cfg!(windows) {
        return std::env::var_os("APPDATA").map(|d| PathBuf::from(d).join("workspace-hub"));
    }
    if let Some(data) = std::env::var_os("XDG_DATA_HOME") {
        return Some(PathBuf::from(data).join("workspace-hub"));
    }
    std::env::var_os("HOME").map(|h| PathBuf::from(h).join(".local/share/workspace-hub"))
}

fn parse_secret(line: &str) -> Option<zeroize::Zeroizing<[u8; 32]>> {
    let hex = line.trim().as_bytes();
    if hex.len() != 64 {
        return None;
    }
    let mut out = zeroize::Zeroizing::new([0u8; 32]);
    let (pairs, _) = hex.as_chunks::<2>();
    for (byte, pair) in out.iter_mut().zip(pairs) {
        let text = std::str::from_utf8(pair).ok()?;
        *byte = u8::from_str_radix(text, 16).ok()?;
    }
    Some(out)
}

fn usage() -> ExitCode {
    eprintln!("usage: ws-hub [--dir DIR] [--port N] [--idle-secs N] [--version V]");
    eprintln!("       the machine secret (64 hex characters) comes on stdin");
    ExitCode::from(2)
}

#[tokio::main]
async fn main() -> ExitCode {
    let mut dir = default_dir();
    let mut port = ws_hub::HUB_PORT;
    let mut idle = Duration::from_secs(60);
    let mut version = env!("CARGO_PKG_VERSION").to_owned();
    let mut args = std::env::args().skip(1);
    while let Some(arg) = args.next() {
        let value = args.next();
        match (arg.as_str(), value) {
            ("--dir", Some(v)) => dir = Some(v.into()),
            ("--port", Some(v)) => match v.parse() {
                Ok(p) => port = p,
                Err(_) => return usage(),
            },
            ("--idle-secs", Some(v)) => match v.parse() {
                Ok(s) => idle = Duration::from_secs(s),
                Err(_) => return usage(),
            },
            ("--version", Some(v)) => version = v,
            _ => return usage(),
        }
    }
    let Some(dir) = dir else {
        eprintln!("ws-hub: no folder: pass --dir or set WORKSPACE_HUB_DIR");
        return ExitCode::from(2);
    };

    let mut line = String::new();
    let mut stdin = tokio::io::BufReader::new(tokio::io::stdin());
    if stdin.read_line(&mut line).await.is_err() {
        return usage();
    }
    let secret = parse_secret(&line);
    zeroize::Zeroize::zeroize(&mut line);
    let Some(secret) = secret else {
        return usage();
    };

    let mut options = HubOptions::new(dir, version);
    options.port = port;
    options.idle = idle;
    options.log = Some(Arc::new(|line: &str| eprintln!("ws-hub: {line}")));
    let hub = start(options, |store_dir| {
        if Store::key_path(store_dir).exists() {
            Store::unlock(store_dir, &Unlock::Machine(&secret))
        } else {
            Store::create(store_dir, &[Unlock::Machine(&secret)], 0).map(|(store, _)| store)
        }
    })
    .await;
    let hub = match hub {
        Ok(hub) => hub,
        Err(e) => {
            eprintln!("ws-hub: {e}");
            return ExitCode::FAILURE;
        }
    };
    tokio::select! {
        () = hub.closed() => {}
        _ = tokio::signal::ctrl_c() => hub.close().await,
    }
    ExitCode::SUCCESS
}
