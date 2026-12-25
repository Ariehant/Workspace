# Security

How Workspace checks access, the limits that keep a public server up, and what is known not to be
covered yet. To report a problem, open a private security advisory on GitHub rather than an issue.

## Pages

Access is per _scope_: a teamspace, someone's private pages, or a page shared on its own. Each doc
(page, database, comments) is placed in one scope, and the sync server, the API, search, exports
and publishing all ask the same in-memory access model before they read or write a doc. See
[Phase 5](PHASE5.md) for the model.

**Workspace roles.** A member is an editor, a commenter or a viewer (`workspace_members.access`).
The access model caps each of a commenter's or viewer's scope roles at `comment` or `view`, so
every path that asks it (sync writes, the API, AI apps over MCP, automations, files, forms) gets
the same answer, and the apps show those pages read-only. Commenters and viewers get no private
pages, can't create teamspaces, upload files, or move or duplicate pages into the workspace.
Changing someone's role or removing them reaches their open connections at once: a lower role
narrows what they get (an edit they make after that is refused and undone on their device), and
removal closes the connection.

**Row and field rules.** Within a database, rules can narrow what people below edit access see
to their own rows and the fields not hidden ([guide](permissions.md)). Each restricted person's
devices get a per-person projection, stored on the server, never the database itself. Their
pushes to it are checked and translated into the database, and a write to a hidden field or row
is refused. Row pages and comments, search, exports, history, notifications, digests, webhooks,
the API and MCP all ask the same rows-and-fields check.

## Attachments

Attachments are stored once per workspace under their content hash (`<sha256>.<ext>`).

- **Downloads** (`GET /api/workspaces/<id>/files/<file id>`) are allowed to someone who may read a
  doc that shows the file, or who uploaded it (a page they're still writing). Membership of the
  workspace alone isn't enough, and guests only get files on pages shared with them. Anything
  else is answered `404`, so whether a file exists isn't told either.
- **Which docs show which files** is kept by the search indexer (`doc_files`): it reads each
  changed doc's current state and records every content hash in it. That covers every kind of
  reference (blocks, covers, icons, database "files" cells, comments, custom emoji) without
  knowing each. A file added a moment ago may not be indexed yet: a download that would be refused
  while the index is behind indexes the workspace first and asks again.
- **Removing** a file from a page ends access through that page once the page is indexed again
  (about a second after the edit).
- **Caching:** files are sent `Cache-Control: private, no-cache` with their hash as `ETag`. The
  browser asks again each time (a `304` when unchanged) and access is checked before that, so a
  file stops showing once its page is no longer shared.
- **Content:** files are sent with `X-Content-Type-Options: nosniff` and `CSP: sandbox`. HTML,
  SVG and XML are always sent as downloads, never shown inline.
- **Published pages** (`/p/<slug>/…`) serve only the files the published pages show, with the
  same `sandbox` CSP and download rule.
- **Signed links** that the API gives integrations work for an hour without signing in, as
  Notion's do. They're only made for files in content the integration may read.

Known limit: a content hash is the file's id. Someone who knows a file's id (because they once
had access to it) and can still edit some page in the same workspace can put that id in their page
and download the file again. Ids aren't shown to people who never had access.

## Sync connections

The sync socket (`/api/sync/<workspace>`) is checked when it opens: the session token, then
membership.

- While that check runs, the socket is paused (nothing more is read off the network). Messages
  that already arrived wait, at most 16 or 1 MB; more is refused (`1008`).
- At most 256 sockets may be in that check at once (`maxPending`); past it, upgrades get `503` and
  apps retry with backoff. A check that takes longer than 10 seconds closes the socket.
- One person may have at most 50 sockets, counting ones still being checked.
- Messages are at most 16 MB, binary only. Sockets that stop answering pings are dropped, and every
  minute each socket's session and membership are checked again.

The local hub on a desktop listens on `127.0.0.1` only and checks its token before upgrading.

## Phone apps

The Android and iOS apps load the web app from `https://localhost` and `capacitor://localhost`, so
they're another origin than the server, and sign in with a token ([how](mobile.md#how-the-apps-connect)).
The app keeps that token in the Android Keystore or the iOS Keychain, not in the web view's
storage, and forgets it when you sign out (which also ends the session on the server).

- **CORS** is answered only for those two origins, and never with credentials: a request from
  them is authenticated by its `Authorization` header alone, and a cookie it carries is ignored.
  A page elsewhere that fetches with the browser's cookie gets no CORS headers, as before.
- **Sync tickets** (`POST /api/sync/ticket`) stand in for the token on the sync socket, which can't
  send headers. A ticket is random (256 bits), works once, for 30 seconds, for the session that
  asked, and lives only in the server's memory (at most 10 000 outstanding; past that the oldest is dropped). The socket still
  checks membership as usual.
- **Media keys** (`POST /api/auth/media-token`) let `<img>` and download links send
  `?media=<key>` instead of the token. A key is `session.expiry.signature`, signed with HMAC-SHA256
  keyed by the session token's hash, so it's useless without that session: it ends when the
  session does, and after 6 hours. It's accepted only on file downloads (`GET`), which check access
  to the file as for anyone, and only when no token header is sent. Keys can end up in logs or
  history like any URL, hence the short life and the narrow use.
- Both endpoints take only a token (`400 bearer_only`), so a cookie-signed page can't get a ticket
  or a key, and their sessions are `mobile` ones (180 days, renewed as they're used), listed as
  phone sessions.

## On this computer (localhost)

- **Bind address.** The server listens on `127.0.0.1` unless `HOST` says otherwise; the Docker
  image sets `HOST=0.0.0.0` inside the container only, and the compose files publish the port on
  `127.0.0.1` (or behind the bundled proxy). Listening on another address outside a container
  logs a warning. The desktop's hub is on `127.0.0.1` only.
- **The hub's API** needs its per-run token and a loopback `Host`, refuses every request that
  carries an `Origin` header (a web page) with 403 (401 on its socket), and sends no CORS
  headers, so no website can drive it. `hub.json` is readable only by you.
- **Sign-in listeners.** Desktop SSO and built-in app sign-ins come back to a one-off listener on
  `127.0.0.1`, on a random port, that takes exactly one answer at `/callback` whose `state` is
  the one this sign-in made (compared in constant time), answers it, and closes every connection;
  a wrong state is refused and closes it too, and it closes after 5 minutes if nothing comes. The
  code is useless without the PKCE verifier only that sign-in holds, and the server's state is
  used once. (An older server sends desktop SSO back without a state; that answer is
  still taken, since its code is bound to the verifier.)
- **IPC.** Every request from the desktop's window to its main process is checked to come from
  the app's own page; anything else is refused.
- **What the window gets.** Provider tokens stay on the server (or, for the desktop's own
  secrets, in the OS keyring through Electron's `safeStorage`, which refuses to store them when
  only plain-text storage is available). The window gets titles, lines and links; tool schemas
  only for the Developer tools and the automation editor.

## AI apps (MCP)

- **On the server,** `/mcp` follows the MCP authorization spec: OAuth 2.1 with PKCE, tokens bound
  to `/mcp`, refresh tokens rotated (one used twice ends the connection). The person picks the
  workspace and Read only or Read and edit on a consent page, and the app then goes through the
  same access checks as that person. Owners can turn AI apps off for a workspace; every
  connection is listed in Settings → Integrations and can be disconnected.
- **On a desktop,** AI apps reach the local hub through a stdio bridge. Off until turned on;
  the hub, not the app's config, decides each app's access, from the list in Settings.
- **Known limit:** prompt injection. An app reading a page may follow instructions someone wrote
  in it. The consent page says so; Read only limits what such instructions can do.

## The web clipper

- The clipper signs in with OAuth 2.1 and PKCE, like AI apps, but its token is held to the
  clipper's routes (`/api/clip`): it can list the databases the person can add rows to, read
  their properties and add rows, and nothing else (no reading pages, no search, no edits).
- `/api/clip` answers CORS only for browser-extension origins (`chrome-extension://`,
  `moz-extension://`), takes the token, never cookies, and is rate limited.
- In the browser it asks only for `activeTab`: it reads a page when you click it, and sends what
  you save to your server only. Disconnect it in Settings → Integrations, or **Sign out** in it.
  Details in the [clipper guide](clipper.md).

## Integrations (other apps' MCP servers)

The server calls other apps' MCP servers for chips and link previews, `/` and `@` insert, AI
context, Quick find, buttons and automations ([integrations guide](integrations.md)).

- **Network.** The same rules as webhooks: https only; every address a name resolves to is
  checked and the connection goes to the one checked (no DNS rebinding); loopback, private,
  link-local and metadata addresses refused, on every redirect hop too; timeouts and a 10 MB cap
  on what's read. `PLUGIN_ALLOW_PRIVATE` and `PLUGIN_ALLOW_HTTP` relax this for your own network.
- **One connection per person.** Only owners and admins turn apps on, change them or give an
  OAuth client. Each person connects their own account (OAuth or a token), and a call always
  uses the connection of the person it runs as: yours for previews, `/` and Quick find; the
  presser's for a button, who must be able to edit the page and be allowed the app (owners and
  admins, or members too if the app says so; guests never); the maker's for an automation,
  checked again on each run. Nobody can use someone else's connection, admins included. A
  turned-off tool, or one the server no longer lists, isn't called.
- **Read-only where nobody presses anything.** Link previews, `/` insert and Quick find only call
  tools the app marks as read-only (and that are on); `/` refuses anything else. Only buttons and
  automations call tools that write. Previews and searches time out (5 and 4 seconds) and are
  rate limited per person.
- **Stored secrets.** Tokens, OAuth tokens and admins' OAuth clients are always sealed with
  AES-256-GCM (with `SECRETS_KEY`, or else a random key the server keeps in `.secrets-key`,
  mode 0600; plain-text ones from before are resealed at start), and never sent to the browser; an OAuth client's secret isn't shown
  again. Members don't see an app's address or how it signs in. Turning an app off deletes
  everyone's connection to it; deleting a user deletes theirs.
- **OAuth sign-in.** PKCE, and a state bound to the browser that started it: a cookie scoped to
  the callback, compared in constant time, used once, within 10 minutes; the state is stored
  hashed, with the person it belongs to. So a sign-in link someone else opens can't attach their
  account to yours. The app's sign-in page must be https. From the desktop app, a start link
  opens the default browser, which must be signed in to Workspace as someone allowed the app.
- **Built-in sign-in.** GitHub, Google and Microsoft sign in with Workspace's own desktop-type
  OAuth apps, back to a listener on `127.0.0.1` (see above), with PKCE and least-privilege scopes.
  The desktop only hands the one-time code to the server; the tokens never reach it.
- **Whose account.** An account is linked only with the email the provider says is verified
  (unverified: refused), and one provider account can belong to only one person in a workspace,
  so nobody can attach someone else's account, or theirs to yours.
- **Activity and revoke.** Each sign-in, disconnect, revoke and read (searches, previews, AI
  context; a line a minute) is logged for the person, kept 180 days; owners and admins can see
  everyone's. **Disconnect & revoke** also revokes the grant at the provider where it can
  (Google, GitHub, RFC 7009 servers) and says so where it can't (Microsoft).
- **The `connected` routes** need a session, Workspace's client header, and an `Origin` that is
  the server's own; they're rate limited per person. A page's AI context stores only what each
  thing is; an AI app reads the contents as the person asking, with their own connections.
- **Known limit:** an answer is another app's text. Added to a page, it's an ordinary edit (in
  page history), but an AI app reading the page later may follow instructions in it.
- **Mail (Gmail and Outlook).** The same sign-in rules (PKCE, a browser-bound state used once, its
  own callback), and the refresh token sealed like the rest. Each mail account belongs to one
  person: only they list, read, answer or disconnect it, admins included; the server checks the
  account is theirs, in that workspace, on every request. Mail isn't stored on the server. HTML
  mail is shown in a sandboxed frame with no scripts and a content security policy; pictures
  from the web load only when the reader asks, so they can't be used to see when mail is read.
  Links in the provider's answers that point to another site are refused.

## The desktop: linked files, webhooks and the app lock

- **Linked files** are read only if they were chosen on this computer (picked, or inside a
  linked folder), after following symlinks; a path in a shared page isn't permission. Programs
  and scripts never open from a page. Details in [the desktop guide](desktop.md#linked-files).
- **Webhooks** from automations and buttons go only to addresses allowed on that computer; one
  that came with a document is held until someone allows it
  ([features](features.md#automations-and-forms)).
- **The app lock** (off until turned on) hides Workspace behind a lock screen until you unlock
  it with the computer's sign-in (Windows Hello; Touch ID on a Mac; your Linux password through
  polkit, with the `.deb`) or Workspace's own PIN. The PIN is kept as a salted scrypt hash. After 5 wrong tries,
  each further try waits 30 seconds, then twice as long each time, across restarts. Changing or
  turning off the lock needs an unlock first. While locked, the window holds only the lock
  screen, not the page, and notifications and the tray show no titles.
  - **What it doesn't do:** it doesn't encrypt the database or files on disk (use the system's
    disk encryption). Someone with your account can still read them.
  - AI apps set up on this computer keep their access through the local hub.
  - Details are in [the desktop guide](desktop.md#lock-workspace).

## The desktop: saved servers and SSH

- Each saved server's sign-in is encrypted with the system keyring, like the one in use; without
  a keyring, none is written to disk.
- **SSH to a server's machine** checks its host key against the fingerprint you confirmed when
  you set it up (SHA-256), every time; a changed key stops it with a warning.
- A password is used once, to add the app's own ed25519 key to that user's
  `~/.ssh/authorized_keys`, and is never stored. The key's private half is kept encrypted with
  the keyring (in memory only, without one). A key file you choose is read from disk each time
  and not copied.
- The app runs only `docker compose` commands for the Workspace server there (with `sudo -n`
  when the user isn't in the `docker` group), never a shell. **Forget SSH access** removes its
  key from `authorized_keys`.

## Teammates over SSH

The server's [SSH gateway](self-hosting.md#teammates-over-ssh) is off unless `SSH_PORT` is
set. In the Docker image it's `sshgate`, a separate Go program (`SSH_GATEWAY=go`); the older
gateway inside the server process (`ssh2`, `SSH_GATEWAY=js`) follows the same rules and goes in
the next release.

- **sshgate is kept apart:** it runs as the server's user, unprivileged in the Docker image (on its
  own it refuses to run as root; the server allows that only when it runs as root itself), never
  sees the database, and asks the server about keys and invites over a Unix socket in a folder only
  that user can open. Every question and answer carries an HMAC-SHA256 under a secret made at each
  start and handed over on its stdin (in no command line or environment); requests more than 60
  seconds off or repeating a nonce are refused. It's sent the SHA-256 of an invite's token, never
  the token, and the server tells it about revocations on the same channel.

- **What it allows:** only forwarding to the server's own HTTP port. Shells, commands,
  subsystems, remote forwards and any other destination are refused.
- **Who gets in:** a person's own registered key (ed25519, ECDSA, or RSA of 2048 bits or more),
  while they're an enabled member of a workspace; or an unused, unexpired invite as the password
  of the user `invite`, once. After 10 failed sign-ins in 10 minutes an address has to wait.
- **The tunnel is only the road:** every request through it still needs the person's sign-in,
  as from anywhere else.
- **Revoking:** deleting a key, removing someone from a workspace, or disabling their account
  closes their connections at once (they can connect again only while they're still in another
  workspace). A connection made with an invite closes 15 minutes later, or when the invite is
  revoked. Everything is checked again every minute.
- **Host key pinning:** the gateway's ed25519 host key is made once and kept. The invite code
  carries its SHA-256 fingerprint, and the desktop checks it on every connection; a different key
  stops it with a warning. There's no trust on first use.
- **The invite code** is a secret like the invite link: it holds the invite's token, and works
  once, for 7 days.
- **The desktop's key** for the server is made on that computer, and its private half is kept
  encrypted with the keyring (in memory only, without one).
- **UPnP** only asks the router on the local network to forward the one port to this computer,
  with a one-hour lease that the app renews.
- Requests through the tunnel all come from the server's own address, so per-address limits
  inside the server count them together; sign-ins are also limited per account.

### Through your own VPS

With a [relay](self-hosting.md#through-your-own-vps), the VPS sits between teammates and the
gateway, but only as a pipe: teammates' SSH sessions to the gateway run inside the forward, end
to end, so the VPS sees encrypted bytes and can't read pages, take a sign-in or pose as the
gateway (its host key is pinned in invite codes as before).

- **Two keys, each held to one port.** Their lines in the VPS account's `authorized_keys` start
  with `restrict,port-forwarding,command="/bin/false"`: no shell, commands, agent or X11
  forwarding, or terminal. Then:
  - the server's key: `permitlisten` and `permitopen` only on `127.0.0.1:R`. It may only listen
    on that loopback port (and open it, which leads back to itself);
  - the join key: `permitopen` only on `127.0.0.1:R`, so it reaches the server's forward and
    nothing else on the VPS or beyond. Its `permitlisten` names `127.0.0.1:1`, a privileged port
    that account can't listen on (OpenSSH has no "none" for these options in `authorized_keys`).
- **The join key is shared.** Every invite code carries it, so anyone with an old code can open
  the forward. That gets them only to the gateway, which still needs a registered key or an
  unused invite, and counts failed sign-ins from the relay together. Setting the relay up again
  makes new keys, which retires the old codes' way in.
- **The VPS's host key is pinned** on both sides: the server checks it on every connection (from
  `SSH_RELAY_FINGERPRINT`), and teammates' apps check it from the invite code.
- **The VPS login** (password or key file) is used once to add the keys and isn't kept. Its
  private keys are kept in the server's `.env` (readable by its owner only), like its other
  secrets. **Stop using it** shows the command that takes the keys off the VPS.
- Needs OpenSSH 7.8 or later on the VPS (for `permitlisten`); the app checks before adding keys.

## The native core

`native/` is the secure core, written in Rust (with a Go SSH gateway and a little C++). The
desktop and its local hub load it as a Node addon, the web app as WebAssembly (only once the
person has an encrypted teamspace; the page's CSP allows `'wasm-unsafe-eval'` for it, which
compiles WASM and never evaluates script). Its first feature is
[encrypted teamspaces](encryption.md) (`E2E_TEAMSPACES=on`): the server stores only sealed
updates and files for them, and checks each sealed update's signature, epoch and author's
access before keeping it. Content readers (search, the API, MCP, automations, forms,
publishing, export, history) skip their pages.

- **Memory-safe by construction.** The crates forbid `unsafe`, except where they cross into
  another language: the C ABI (`ws-ffi`) and the calls into the C++ chunker (`ws-fast`) keep
  every unsafe block in one file with a safety note, and the C ABI is checked under Miri. The
  Node and WASM bindings have no unsafe code of their own. Secrets are zeroed when dropped and
  never printed (`Debug` is redacted). Releases keep integer overflow checks on and abort on
  panic.
- **Checked in CI.** Clippy with warnings as errors, `cargo deny` (advisories, licences,
  sources), the C++ under AddressSanitizer and UBSan, Go with the race detector, `staticcheck`
  and `govulncheck`, and the wire format against `packages/sync` on every change. Weekly: Miri
  and fuzzing of the decoders.
- **Standard constructions only**: XChaCha20-Poly1305, HPKE (RFC 9180) for handing keys to
  devices, Ed25519 signatures, Argon2id for passphrases, keyed BLAKE3 for file ids.

The design, what it protects against, and what it doesn't, are in
[the threat model](native/threat-model.md) and [the end-to-end design](native/e2e-design.md).

## Dependencies

`pnpm audit` is kept clean for what the server runs. Where a package we use brings in an older
version of something with an advisory, `pnpm.overrides` in the root `package.json` pins a fixed
one until that package moves on.
