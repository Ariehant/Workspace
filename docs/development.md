# Developing Workspace

How to build Workspace from source, run its tests, and find your way around the code. For what a
change needs before it's merged, see [CONTRIBUTING.md](../CONTRIBUTING.md).

## Build and test

You need Node.js 22.13 or later (24 LTS recommended) and pnpm 10 (`corepack enable`).

```sh
pnpm install
pnpm dev               # the desktop app with hot reload
```

| Command             | What it does                                                                      |
| ------------------- | --------------------------------------------------------------------------------- |
| `pnpm dev`          | Run the desktop app in development mode                                           |
| `pnpm dev:web`      | The web app with hot reload (`VITE_SERVER=<server url>`)                          |
| `pnpm build`        | Build every package                                                               |
| `pnpm lint`         | ESLint, and a check of every link in the Markdown docs                            |
| `pnpm typecheck`    | Type-check every package                                                          |
| `pnpm test`         | Unit and integration tests (Vitest, with a throwaway Postgres)                    |
| `pnpm test:e2e`     | End-to-end tests driving the real Electron app (Playwright)                       |
| `pnpm test:e2e:web` | The web app's end-to-end tests (Chromium, real server)                            |
| `pnpm format`       | Prettier                                                                          |
| `pnpm package`      | Build the `.deb` and AppImage into `apps/desktop/dist/`                           |
| `pnpm bench`        | The performance budgets' pure-code suite ([more](../CONTRIBUTING.md#performance)) |

### The native core (optional)

`native/` holds the secure core: Rust (keys, sealed updates, encrypted files, the encrypted
local store), a Go SSH gateway, and C++ for content-defined chunking. The app runs without it;
it's used when it's built. To build it you need [Rust](https://rustup.rs) (stable, 1.89 or
later), and for the WASM build the `wasm32-unknown-unknown` target and
`wasm-bindgen-cli` at the version the crate pins:

```sh
rustup target add wasm32-unknown-unknown
cargo install wasm-bindgen-cli --version 0.2.130 --locked
pnpm --filter @workspace/native build:native            # the addon and both WASM builds
pnpm --filter @workspace/native build:native --addon    # just the addon (what packaging needs)
pnpm --filter @workspace/native test
```

`build:native` puts the napi addon at `packages/native/dist/ws_node.node` (packaged into the
desktop app's `resources/native/`) and the WASM builds in `packages/native/dist/wasm-node` and
`wasm-web`. Without cargo it prints a warning and stops; `WORKSPACE_NATIVE=required` (CI and
releases) makes that an error. Inside `native/` it's a normal Cargo workspace (`cargo test
--workspace`); [native/README.md](../native/README.md) has the Go and C++ parts, and
[the threat model](native/threat-model.md) and [the end-to-end design](native/e2e-design.md)
explain the design.

The Windows installer is built on Windows: `pnpm --filter @workspace/desktop package:win` (into
`apps/desktop/dist/`). The Mac apps are built on a Mac: `pnpm --filter @workspace/desktop
package:mac` and `pnpm --filter @workspace/calendar package:mac` make universal `.dmg`s (Intel and
Apple Silicon), signed ad hoc. For the secure core in them, build the addon for both first:
`rustup target add aarch64-apple-darwin x86_64-apple-darwin`, then `pnpm --filter
@workspace/native build:native --addon --universal`. `node scripts/mac-icons.mjs` redraws the
Mac icons from the apps' SVGs. End-to-end tests need a display: on a headless machine, run
`pnpm --filter @workspace/desktop build`, then `xvfb-run -a pnpm test:e2e`. See [CONTRIBUTING.md](../CONTRIBUTING.md) for how the
repo is organised and what a change needs before it's merged.

### The phone apps and the clipper

`apps/mobile` holds the Android and iOS apps (Capacitor), around the web app's app build
(`pnpm --filter @workspace/web build:app`, into `apps/web/dist-app`). Capacitor's command line
needs Node.js 24; Android needs JDK 21 and the Android SDK, iOS a Mac with Xcode 16 or later. The
commands and their tests (an Android emulator, an iOS Simulator) are in
[the phone guide](mobile.md#building-the-apps). `apps/clipper` is the browser extension:
`pnpm --filter @workspace/clipper build`, then load `apps/clipper/dist` in the browser
([clipper guide](clipper.md)).

### From source to a package

To build the installable packages yourself (Node.js 22.13 or later):

```sh
git clone https://github.com/Ariehant/Workspace.git
cd Workspace
corepack enable        # pnpm, at the version the repo pins
pnpm install
pnpm --filter @workspace/native build:native --addon   # optional, needs Rust
pnpm package           # .deb and AppImage in apps/desktop/dist/
sudo apt install ./apps/desktop/dist/workspace-app_*_amd64.deb
```

## Architecture

```mermaid
flowchart LR
  subgraph desktop["Desktop app (Electron)"]
    ui["React UI · TipTap editor"] <--> main["Main process<br/>Yjs docs · SQLite · files"]
  end
  main <--> hub["Local hub<br/>127.0.0.1 · /v1 · /mcp"]
  local["Workspace Calendar<br/>AI apps on this computer"] --> hub
  subgraph server["Self-hosted server (Docker Compose)"]
    caddy["Caddy (HTTPS)"] --> api["Fastify<br/>sync · REST · /v1 API · jobs"]
    api --> pg[("Postgres")]
    api --> files[("Files or S3")]
  end
  hub <-- "WebSocket sync" --> caddy
  browser["Web app<br/>(browser, Android and iOS apps)"] <--> caddy
  clipper["Web clipper<br/>(Chrome, Firefox)"] -- "/api/clip" --> caddy
  integrations["Integrations<br/>(Notion SDK)"] --> caddy
  ai["AI apps over MCP<br/>(your sign-in)"] --> caddy
  api -- "integrations (MCP)" --> apps["Other apps' MCP servers"]
```

- **Every page and database is a Yjs document.** Concurrent and offline edits always merge, so
  sync and real-time collaboration are additions, not rewrites.
- **The desktop's main process owns the data.** It keeps live documents, appends each update to
  SQLite (`node:sqlite`, with FTS5 search) and relays it to windows, which are sandboxed and use
  a typed preload API.
- **The server checks every write.** Sync messages are authorized per document and per role, and
  the API, forms and automations edit documents through the same checks.
- **One hub per computer.** The desktop apps share a small local process that keeps a copy of
  each workspace, syncs it with the server, and serves the API and MCP to local apps.
- **AI apps work as a person.** `/mcp` takes OAuth sign-in (or an integration token) and goes
  through the same access checks as the API, so an app sees and changes only what its person
  may. Integrations are the same protocol outbound: the server calls other apps' MCP servers
  with each person's own connection, for previews, `/`, Quick find, buttons and automations.
- **One UI, two hosts.** `packages/app` reaches its host only through a `Platform` interface, so
  the desktop and the web app share every screen. The phone apps are the web app's app build in
  Capacitor, with a token instead of a cookie and a small native bridge (`apps/mobile`).
- **Security-critical code is in memory-safe Rust.** `native/` does the cryptography and the
  encrypted local store, and its SSH gateway is written in Go (the server's default). `packages/native` loads it as a
  napi addon in Node and Electron and as WASM on the server and in the browser, only when
  something needs it, so it costs no memory otherwise.

| Path                      | What's there                                                        |
| ------------------------- | ------------------------------------------------------------------- |
| `apps/desktop`            | Electron main process, preload bridge, packaging, E2E tests         |
| `apps/server`             | The server: auth, sync, search, files, the `/v1` API, jobs          |
| `apps/web`                | The web app: the shared UI served by the server                     |
| `apps/calendar`           | Workspace Calendar: dated database rows as a calendar (Electron)    |
| `apps/mobile`             | The Android and iOS apps: the web app's app build in Capacitor      |
| `apps/clipper`            | The web clipper: a browser extension for Chrome and Firefox         |
| `packages/core`           | The data model on Yjs: pages, the page tree, blocks, comments       |
| `packages/editor`         | TipTap extensions for every block type                              |
| `packages/database`       | Properties, formulas, filters, sorts, views, automations            |
| `packages/app`            | Shared React screens: sidebar, pages, databases, settings           |
| `packages/ui`             | Design tokens, themes and components                                |
| `packages/storage-local`  | SQLite persistence and search for the desktop                       |
| `packages/storage-remote` | Postgres store for the server: migrations, the update log, accounts |
| `packages/sync`           | The sync protocol: messages, the server hub and clients             |
| `packages/hub`            | The local hub: one process per computer for the desktop apps        |
| `packages/api-core`       | The API's operations, shared by the server and the hub              |
| `packages/mcp`            | The MCP tools for AI apps, over the API's operations                |
| `packages/api-model`      | Notion's API objects, both ways                                     |
| `packages/importers`      | Notion, Word, Evernote, Trello, Asana, Jira, Confluence, Markdown   |
| `packages/exporters`      | Markdown, CSV, HTML, PDF and backups                                |
| `packages/mail`           | Gmail and Outlook behind one mail interface, for the Inbox          |
| `packages/perf`           | The performance budgets: a large generated workspace and benchmarks |
| `packages/native`         | Loads the secure core: the napi addon (Node, Electron) or WASM      |
| `native`                  | The secure core: Rust crates, Go SSH gateway, C++ chunking          |
| `infra`                   | Docker Compose stack, Caddyfile, systemd unit, backup script        |

The design decisions and their reasons are in [PLAN.md](PLAN.md#1-architecture).

## Roadmap

| Phase                         | Status  | Plan and notes                       |
| ----------------------------- | ------- | ------------------------------------ |
| 0. Foundation                 | ✅ Done | [PLAN.md](PLAN.md#8-phase-0-outcome) |
| 1. Editor and navigation      | ✅ Done | [PHASE1.md](PHASE1.md)               |
| 2. Databases                  | ✅ Done | [PHASE2.md](PHASE2.md)               |
| 3. Power features             | ✅ Done | [PHASE3.md](PHASE3.md)               |
| 4. Sync server                | ✅ Done | [PHASE4.md](PHASE4.md)               |
| 5. Collaboration              | ✅ Done | [PHASE5.md](PHASE5.md)               |
| 6. Automations and API        | ✅ Done | [PHASE6.md](PHASE6.md)               |
| 7. Polish and release (v1.0)  | ✅ Done | [PHASE7.md](PHASE7.md)               |
| 8. Notion's newer features    | ✅ Done | [PHASE8.md](PHASE8.md)               |
| 9. Plugins, then Integrations | ✅ Done | [PHASE9.md](PHASE9.md)               |
| Mac, Android and iOS apps     | ✅ Done | [Phone guide](mobile.md)             |

Out of scope: Notion AI (no AI is built in; connect your own over MCP) and the marketplace. Mail
comes through your Gmail and Outlook accounts in the Inbox, and the calendar is
[Workspace Calendar](calendar-app/README.md).
