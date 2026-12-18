# Phase 9: Plugins, then Integrations

**Status:** built in two rounds of three pull requests. First Plugins: P1 (the server), P2
(Settings → Plugins) and P3 (docs and screenshots). Then [Integrations](#integrations-i1i3),
which replaced them: I1 (the directory and per-person connections), I2 (`/` insert and Quick
find) and I3 (link previews, docs and screenshots).

## Context

Workspace already let AI apps connect to it over MCP (`/mcp` on the server, and the desktop's
local hub). AI apps are only one kind of MCP app, though: GitHub, Slack, issue trackers and other
Workspaces serve MCP too. So "AI apps" became **Plugins**, one idea in both directions:

- **Inbound:** apps connect to Workspace (what `/mcp` already did). Unchanged, apart from where
  it's shown: Settings → Plugins.
- **Outbound:** Workspace connects to other apps' MCP servers, and buttons and automations call
  their tools.

Choices, made with the owner:

- **Both directions on one page.** The protocol is the same, so the two sides share one tab.
- **Through the server, over https and OAuth.** An outbound call runs on the server, so any
  browser can set one up and use it, and a person doesn't need the desktop app, a tunnel or SSH
  to reach an app. Workspaces with no server skip plugin steps, and say so.
- **All of it at once:** server, settings, steps in buttons and automations, security, docs.

## P1: The server

- **Storage:** migration 23, a `plugins` table per workspace. It holds the address, how the
  plugin signs in (none, a header, OAuth), who may use it, the tools last listed, the tools
  turned off, a status and its last error. An OAuth sign-in's pending state is stored hashed,
  with who started it and when it expires.
- **The client:** the MCP SDK's client over streamable HTTP, through a guarded `fetch`.
  - That `fetch` is an undici agent whose connect resolves the name, refuses private addresses
    and connects to the address it checked.
  - It has timeouts and a 10 MB cap on what it reads.
  - Sign-ins are sealed with `SECRETS_KEY` (AES-256-GCM).
  - A 401 means the plugin needs signing in again; other errors mean it can't be reached.
- **Running a call:** as the person who pressed the button, or the maker of the automation,
  with the same access checks as the API. Arguments are read through the API's view as that
  person. An answer added to the page is a Markdown append, and one put in a property is typed
  to that property.
- **Steps:** `{ kind: 'plugin' }` in buttons and in automations' actions. The desktop's own
  automation runner drops them with a notice.
- **Tests:**
  - a header plugin: permissions, members, a turned-off tool, a failure, a wrong key;
  - private and http addresses refused;
  - OAuth against the server's own `/mcp`: the browser binding, once only, and a button
    searching;
  - an automation writing into a row's properties;
  - secrets.

## P2: Settings → Plugins

- One tab, two sections: _Apps that connect to Workspace_ (the old AI apps panel) and _Apps
  Workspace connects to_.
- **Adding a plugin:** a name, the address, how it signs in, and who may use it. Tools are
  listed with what they do and whether they can change things, and each can be turned off.
- **OAuth from the desktop:** the session cookie is SameSite=Strict and isn't in the system
  browser, so the sign-in starts from `/api/plugins/oauth/start`. That route needs a cookie
  session as an owner or admin, binds the state to that browser, and redirects to the app.
- **E2E:** the server's own `/mcp` is added and signed in to through the UI, one tool is turned
  off, and a button calls `search` and adds the answer to the page.

## P3: Docs and screenshots

- A plugins guide, and sections on plugins in security, self-hosting and features, and in the
  README. (Integrations later replaced all of them.)
- **Screenshots:**
  - Settings → Plugins, with a stand-in issue tracker (an API key) and a second Workspace
    (OAuth);
  - a button's _Call a plugin_ step;
  - the tracker's answer on the page.
- **Argument order:** the step editor now lists a tool's required arguments first. Postgres's
  `jsonb` reorders an object's keys, so the order they were declared in is lost.
- **Registration wording:** the add form said an app might ask you to register Workspace by
  hand. Only dynamic client registration is supported, so the form and the guide now say that.

## Integrations (I1–I3)

### Why Plugins became Integrations

Plugins weren't what the owner meant. They were for admins only: one shared sign-in for the whole
workspace, pasted MCP addresses, and tools used only from a step in buttons and automations, with
every argument mapped by hand. The owner wanted **connectors like ChatGPT's or Claude's**: a
directory of apps, each person connecting their own account, and the apps showing up where you
work. Choices, made with the owner:

- **Both directions,** still on one page: AI apps connecting to Workspace (`/mcp`), and Workspace
  connecting to other apps.
- **Per person:** admins choose which apps are on; each member connects their own account.
- **Four places in Workspace:** link previews, `/` insert, Quick find, and buttons and
  automations.
- **The name:** Integrations. Settings → Integrations also took in the API integrations (tokens
  and webhooks) from Members, under _For developers_, so there's one place for all of it.

Internal names (the `plugins` table, `/api/workspaces/:id/plugins`, `PLUGIN_ALLOW_*`) stayed, to
keep the change small.

### I1: The directory and per-person connections

- **Storage:** migration 24. `plugins` gains `catalog_key` and a sealed `oauth_client`; a new
  `plugin_connections` table holds each person's sealed sign-in, status, last error, last use and
  pending sign-in (hashed state, expiry), keyed by app and person. A plugin's existing sign-in
  moved to the person who added it.
- **The directory** (`packages/core/src/integrations.ts`): GitHub (a token per person), Slack and
  Google Drive (an admin-registered OAuth client, as neither allows dynamic registration),
  Linear, Notion, Jira & Confluence, Asana, Sentry (OAuth with dynamic registration), and another
  Workspace (its address asked for). Vendors' addresses are prefilled and editable. Figma was left
  out: it only lets approved clients connect.
- **The client:** sessions keyed by app and person. OAuth uses the admin's client when there is
  one, else the client the connection registered for itself. A 401 marks that person's
  connection as needing a new sign-in. A call with no connection fails with _Connect your …
  account in Settings → Integrations_.
- **Settings → Integrations:** _Your apps_ (Connect, Disconnect, a token field, and for admins
  who may use it, the address, the OAuth client with its redirect address, and tools), the
  directory to turn apps on, adding any app by its MCP address, the AI apps panel, and _For
  developers_.
- **Fixes on the way:** the desktop's IPC allowlist lacked the plugin and AI-app routes, so those
  screens failed on the desktop; they're allowed now.

### I2: `/` insert and Quick find

- `POST /plugins/:id/run` runs one **read-only** tool as you (anything else is refused) and
  returns its answer as Markdown: a list of links when it's a list of items.
- `GET /plugins/search?q=` searches each of your connected apps that has a search tool (the
  directory's, or a read-only `search(query)`), 4 seconds each, and merges what they find.
- `/` **From an integration** opens a dialog (an app, a tool, a form from its arguments, Run,
  Insert). Quick find shows **In your apps** under your pages.
- Both are rate limited per person.

### I3: Link previews, docs and screenshots

- `POST /plugins/preview` reads a link through the first connected app with a recipe for it:
  GitHub issues and pull requests, Linear and Jira issues, Notion pages, Sentry issues, and
  another Workspace's pages (`/w/<workspace>#page=<id>` on the app's own server, read with
  `fetch`). Only a read-only tool the app lists is used, within 5 seconds; otherwise the plain
  web preview. The app's own link preview tries it first.
- Quick find's directory search tools must also say they only read.
- An [integrations guide](integrations.md), and sections in
  [security](security.md#integrations-other-apps-mcp-servers),
  [self-hosting](self-hosting.md#integrations) (registering Slack and Google clients) and
  [features](features.md#integrations), and the README.
- **Screenshots,** with a stand-in issue tracker and a second Workspace: Settings →
  Integrations, a button's _Call an integration_ step and its answer, `/` insert, Quick find and
  a link preview.

## Later: mail in the Inbox (M1)

- Gmail and Outlook are directory apps with `mail` set. They sign in with an admin's OAuth client
  but call the providers' REST APIs (Gmail API, Microsoft Graph), not MCP, from
  `@workspace/mail`.
- `mail_accounts` (migration 25): several accounts per person per app, the refresh token sealed.
  Its own sign-in (`/api/mail/oauth/start` and `/callback`), the account's address read from the
  provider. Integrations is where accounts are added and removed; the Inbox only reads them.
- `/api/workspaces/:id/mail/…`: accounts, threads (one account, or all merged by date with a
  cursor per account; an account that fails is reported, not fatal), a thread, reply, archive,
  read and send. On the desktop, the same routes through the sync allowlist.
- The Inbox has Notifications and Mail tabs; Mail opens a screen with every inbox, each account
  and a reader. Tests: a fake Google and Microsoft (`@workspace/mail/testing`) for unit, server
  and browser tests.
- Not yet: attachments, drafts, labels and folders other than the inbox, and new-mail
  notifications.

## Later: server power and sync pause (S1)

- `LocalServer` (`apps/desktop/src/main/server-setup.ts`): `check()` reads `docker compose ps
--all --format json` and `/api/ready` into a state (`not-set-up`, `stopped`, `starting`,
  `running`, `unhealthy` after 3 minutes up without answering, with the last log lines), and
  `control('start' | 'stop' | 'restart')`. Without Docker access they go through pkexec and
  `infra/install.sh --local --action`, which also has `status` and `apply`.
- The compose file's restart policy is `${RESTART_POLICY:-unless-stopped}`; "start with the computer"
  writes it to `.env` and runs `docker update --restart` on the containers when it can (else it
  applies at the next start).
- `ServerAutomation` (`server-auto.ts`), the `server.auto` setting: start when the app opens,
  stop on quit (before quitting, 20 s at most), and a schedule checked every minute and on
  resume. It acts only when the schedule's answer changes, so a manual Start or Stop holds.
- Sync **Pause**: the `sync.paused` setting. The hub's link to the server is removed (`DELETE
/hub/upstream/<ws>`; its outbox stays), no signal connection, Sync now refuses. The direct
  mode stops its client and keeps the outbox.
- Tests: unit tests for the state, `ps` parsing and the schedule; the hub unlink; desktop e2e
  with a stand-in `docker` (the card, the policy) and two desktops with a real server (paused
  changes stay put across a restart, then reach the other device after Resume); CI runs
  `install.sh --action` against the real stack.

## Later: saved servers and VPS control (S2)

- `SavedServers` (`apps/desktop/src/main/sync/servers.ts`), the `sync.servers` setting: each
  server's address, account, sign-in token and SSH access, the secrets sealed with the keyring
  (`secrets.ts`). The current server's token stays in `sync.token`; switching stashes it in its
  entry and takes the target's.
- `SyncService.switchServer(id | null)`: unlinks the hub (`DELETE /hub/upstream/<ws>`), forgets
  the workspace (pages stay) and starts a new hub workspace, then signs in with the saved token
  if the server still takes it (else signs in again). `removeServer` refuses the one in use and
  logs out of the others. Start syncing now syncs once even in manual mode when the hub already
  had the workspace from before.
- Settings stays open where it was across the window reload that follows a server replacing a
  doc (the members doc, after switching): the open section is kept in `sessionStorage`.
- `remote-server.ts` (`ssh2`, pure JS; `cpu-features` and `.node` files are left out of the
  bundle): read the host key (SHA-256), set up access (password once → the app's ed25519 key in
  `authorized_keys`, or a key file), find Docker (group or `sudo -n`) and the compose project
  (`workspace` or `workspace-local`), then `ps`, `start`, `stop`, `restart` and `logs` only.
  `ServerMachines` (`sync/machines.ts`) keeps the state; the IPC is `remote:*`.
- Tests: unit tests against a stand-in SSH machine (`testing/ssh-host.ts`, an `ssh2` server with
  fake `docker` and `sudo`): host key, password and key setup, a changed host key, a wrong
  password, sudo, no server; saved servers sealing; desktop e2e with two real servers (upload to
  one, add the other, switch back without signing in, merge) and the SSH card (Stop, Start,
  forget).

## Later: teammates over SSH (S3)

- **The gateway** (`apps/server/src/ssh/gateway.ts`, `ssh2`): on when `SSH_PORT` is set; the
  ed25519 host key made once (`SSH_HOST_KEY_FILE`). Publickey auth against `ssh_keys`
  (migration 27; `SshKeys` in storage-remote, up to 20 a person, a fingerprint belongs to one
  person), or the user `invite` with a valid invite token as the password. Only `direct-tcpip`
  to `workspace` is accepted, piped to the server's own address. Removing a member, disabling a
  user or deleting a key closes connections (`closeUser`, `closeKey`); a recheck every minute
  catches the rest. 10 failures per address in 10 minutes, a 30 s sign-in limit, 500
  connections at most.
- Routes: `GET /api/ssh/info`, `GET`/`POST /api/ssh/keys`, `DELETE /api/ssh/keys/:id`. A new
  invite carries `code` (`wsinv1:` + base64url JSON: host, port, fingerprint, token, email,
  workspace, seat; `packages/core/src/invite-code.ts`) when the gateway has an address.
- The bundle defines `require`, `__filename` and `__dirname` for `ssh2` under ESM.
- `infra/docker-compose.ssh.yml` turns it on; `install.sh` and the desktop add it with `-f` when
  it's there.
- **Joining** (`SyncService.join`): an `SshTunnel` (`sync/ssh-tunnel.ts`) on a fixed local port
  with the code's fingerprint pinned and the invite as the password; sign up (or sign in and
  accept); a new ed25519 key registered and sealed (`tunnelKey`); reconnect with it. Saved
  servers keep the SSH route; `ServerTunnels` brings the tunnel up before syncing or switching.
- **The host** (`LocalServer.setSsh`, `TeammatesSshControl` in `teammates-ssh.ts`): `.env` keys
  and the compose file, applied with `compose up -d` (or `install.sh --action apply`);
  UPnP (`upnp.ts`: SSDP, the device description, SOAP `AddPortMapping`, `GetExternalIPAddress`)
  with a one-hour lease renewed every 30 minutes, and the outside address classified (public,
  private, carrier-grade NAT).
- Tests: the gateway against an `ssh2` client (an invite works once and the tunnel still needs a
  sign-in; keys; removal and key deletion close connections; only forwards; a wrong host key;
  the kept host key and the rate limit; invite codes), the tunnel against a fake gateway, UPnP
  parsing and a fake router, the host settings with a fake router, and desktop e2e: a teammate
  joins with a code over a real gateway, syncs after a restart and is cut off when removed; the
  server card turns the gateway on and off with a stand-in `docker`.

## Later: the VPS relay (S4)

- **Keys on the VPS** (`relayAuthorizedKeys` in `packages/core/src/relay-keys.ts`): two lines
  tagged `workspace-relay-<id>`, both `restrict,port-forwarding,command="/bin/false"`; the
  server's key with `permitlisten`/`permitopen` on `127.0.0.1:R`, the join key with `permitopen`
  on it and `permitlisten="127.0.0.1:1"` (sshd refuses `none` in `authorized_keys`: "bad key
  options: invalid permission port").
- **The server** (`apps/server/src/ssh/relay.ts`, `SshRelay`): with `SSH_RELAY_*` (and
  `SSH_PORT`), the gateway keeps an `ssh2` client to the VPS, host key pinned, keepalive every
  15 s, `forwardIn('127.0.0.1', R)`; each forwarded connection goes into the gateway with
  `Server.injectSocket` (counted as the address `relay`). Backoff 1 s to 60 s. `/api/ssh/info`
  has `relay` (host, port, fingerprint, state, error). Invite codes carry `relay` (`v`: host,
  port, user, fingerprint, R, the join key's base64) and `host: ''` when the gateway has no
  address of its own.
- **Joining** (`SshTunnel`): with a relay, a first `ssh2` client signs in to the VPS with the
  join key (its host key pinned), `forwardOut` to `127.0.0.1:R`, and the gateway connection runs
  over that stream (`sock`). Saved servers keep the route's relay, the join key sealed
  (`relayKey`).
- **The host** (`relay-setup.ts`): signs in with the VPS login (password or key file), checks
  OpenSSH ≥ 7.8 (the server's banner), finds a free loopback port by listening on it, appends
  the two lines (or swaps out an earlier relay's on the same VPS), and tries them: the server's
  key listens, the join key gets through. `LocalServer.setRelay` writes `.env` and the compose
  file; relay only sets `SSH_BIND=127.0.0.1`. `checkRelay` goes the teammates' way and expects
  an SSH banner. **Stop using it** clears it and shows the `sed` command for the VPS.
- Tests against a real OpenSSH sshd (`apps/server/src/ssh/test-sshd.ts`, skipped without one;
  the admin's key gets its own `HOME` through `environment=`, so the real one is never
  touched): the reverse forward and a teammate through it; each key's limits (other ports, other
  listens, exec); a wrong VPS key; the desktop setup (keys added and tried, replaced, a wrong
  host key or login refused, the check); desktop e2e: a teammate joins and syncs through the
  relay, and the host sets it up from the card, sees it connected, and stops it.

## Later: logos

The directory shows each app's logo where Simple Icons (CC0) has one, as an SVG path in
`packages/core/src/integration-icons.ts`, with no new dependency. Slack isn't there, so it keeps
its letter, as custom apps do.

## Later: workspace roles (R1)

- A member is an **Editor**, **Commenter** or **Viewer**: migration 26 adds `access` (`edit`,
  `comment`, `view`; default `edit`, so existing members are editors) to `workspace_members`
  and `workspace_invites`. `role` stays owner / admin / member / guest, so every check of
  `'member'` still holds.
- `rolesFor` caps every scope role at a member's access; `contributes()` (owner, admin, or
  member with `edit`) gates private pages, new teamspaces, uploads and moves or duplicates into a
  workspace.
- The members doc carries `access` (only when it's below `edit`), so the apps know without
  asking. The Members dialog speaks in seats (Owner, Admin, Editor, Commenter, Viewer, Guest):
  invite as, change, and the invite list. The invite page says "as a viewer".
- A second invite never lowers anyone (`membershipRank`).
- Tests: `rolesFor` caps, the store (invites, ranking, `setRole`), the server (invited as a
  viewer, listed, changed; a viewer's sync edit and comment refused and reset, no teamspace,
  private pages or upload; a commenter's comment stored; back to editor), and the web E2E (a
  viewer's open page turns read-only live, then commenter, then editor).

## Later: file queue, whose workspace, Connect AI (Q1–Q3)

- **File queue** (`packages/sync/src/transfers.ts`, no I/O): `TransferQueue` orders attachment
  transfers on the desktop (`SyncService`) and in the hub (`Upstream`). Uploads wait while
  changes are unsent (`ready`, kicked on every ack); a download someone is waiting for is
  priority 0; then oldest first (the hub's `files.added_at`, a new column); one upload and two
  downloads at a time; a failure backs off (1 s … 5 min) without blocking the line, and a 413
  is dropped. `putFile`/`getFile` report progress and take an abort signal. `SyncInfo.transfers`
  (this app's queue and the hub's, from `/hub/status`) feeds the sidebar label and Settings →
  Sync's **File queue**.
- **Whose workspace:** `GET /api/workspaces` adds `owner` (the first owner's name), and invite
  codes carry it (`o`). The desktop keeps `{name, owner}` with each saved server (from the code
  on join, from the server on enable and once a run). Settings → Sync lists this computer's
  server under **Servers** and every other one under **Team shared connections & workspaces**,
  named by its workspace (its address until known).
- **Connect AI:** Settings → AI apps on this computer is now **Connect AI** (the hub's
  messages, the e2e and the docs' anchor `#connect-ai-on-this-computer-no-server` follow).
- Tests: the queue's order, priority, de-duplication, gate, retries, give-up, pause and cancel
  (unit); the hub's status after a sync; the core invite code with and without an owner; the
  server's owner in workspaces and codes; desktop e2e: a file added offline waits in the queue
  and goes when the server is back, and the SSH join, relay and servers lists show the workspace
  and owner.

## Not done yet

- Integration calls from a desktop with no server (through the local hub).
- Integration tools as automation **triggers** (MCP has no standard events yet).
- Testing against the real vendors' servers: the tests use stand-ins, and the directory's search
  and preview tool names follow the vendors' published servers, so they're only used when an app
  lists them.
