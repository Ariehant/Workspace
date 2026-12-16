# Phase 9: Plugins, both ways

**Status:** built in three pull requests: P1 (the server), P2 (Settings → Plugins) and P3 (docs
and screenshots).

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

- A [plugins guide](plugins.md). Sections on plugins in [security](security.md#plugins-other-apps-mcp-servers),
  [self-hosting](self-hosting.md#plugins) and [features](features.md#plugins), and in the README.
- **Screenshots:**
  - Settings → Plugins, with a stand-in issue tracker (an API key) and a second Workspace
    (OAuth);
  - a button's _Call a plugin_ step;
  - the tracker's answer on the page.
- **Argument order:** the step editor now lists a tool's required arguments first. Postgres's
  `jsonb` reorders an object's keys, so the order they were declared in is lost.
- **Registration wording:** the add form said an app might ask you to register Workspace by
  hand. Only dynamic client registration is supported, so the form and the guide now say that.

## Not done yet

- Plugin calls from a desktop with no server (through the local hub).
- Apps whose OAuth needs a client registered by hand (a client id and secret typed in).
- Plugin tools as automation **triggers** (MCP has no standard events yet).
