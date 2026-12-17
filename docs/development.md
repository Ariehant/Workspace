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

The Windows installer is built on Windows: `pnpm --filter @workspace/desktop package:win` (into
`apps/desktop/dist/`). End-to-end tests need a display: on a headless machine, run
`pnpm --filter @workspace/desktop build`, then `xvfb-run -a pnpm test:e2e`. See [CONTRIBUTING.md](../CONTRIBUTING.md) for how the
repo is organised and what a change needs before it's merged.

### From source to a package

To build the installable packages yourself (Node.js 22.13 or later):

```sh
git clone https://github.com/Ariehant/Workspace.git
cd Workspace
corepack enable        # pnpm, at the version the repo pins
pnpm install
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
  browser["Web app"] <--> caddy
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
  the desktop and the web app share every screen.

| Path                      | What's there                                                        |
| ------------------------- | ------------------------------------------------------------------- |
| `apps/desktop`            | Electron main process, preload bridge, packaging, E2E tests         |
| `apps/server`             | The server: auth, sync, search, files, the `/v1` API, jobs          |
| `apps/web`                | The web app: the shared UI served by the server                     |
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
| `infra`                   | Docker Compose stack, Caddyfile, systemd unit, backup script        |

The design decisions and their reasons are in [PLAN.md](PLAN.md#1-architecture).

## Roadmap

| Phase                        | Status  | Plan and notes                       |
| ---------------------------- | ------- | ------------------------------------ |
| 0. Foundation                | ✅ Done | [PLAN.md](PLAN.md#8-phase-0-outcome) |
| 1. Editor and navigation     | ✅ Done | [PHASE1.md](PHASE1.md)               |
| 2. Databases                 | ✅ Done | [PHASE2.md](PHASE2.md)               |
| 3. Power features            | ✅ Done | [PHASE3.md](PHASE3.md)               |
| 4. Sync server               | ✅ Done | [PHASE4.md](PHASE4.md)               |
| 5. Collaboration             | ✅ Done | [PHASE5.md](PHASE5.md)               |
| 6. Automations and API       | ✅ Done | [PHASE6.md](PHASE6.md)               |
| 7. Polish and release (v1.0) | ✅ Done | [PHASE7.md](PHASE7.md)               |
| 8. Notion's newer features   | ✅ Done | [PHASE8.md](PHASE8.md)               |

Out of scope: Notion AI (no AI is built in; connect your own over MCP), Notion Mail, Notion
Calendar as a separate app, and the marketplace.
