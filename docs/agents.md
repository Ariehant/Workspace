# AI agents: ChatGPT, Claude, Gemini, Grok and others

Any AI app that supports **MCP** (the Model Context Protocol) can connect to your Workspace and work
in it: search, read pages and databases, create and change pages and rows, comment. There's one
address for all of them, and they connect with **your sign-in** (password or your single sign-on),
not with a token you copy around.

This is one side of Settings → **Integrations**. The other side, Workspace connecting to other
apps' MCP servers, is in the [integrations guide](integrations.md).

```
https://notes.example.com/mcp
```

Your server's address, followed by `/mcp`. Settings → **Integrations** shows it, with a copy button.

## How connecting works

1. In the AI app, add a connector (some apps call it an app, an integration or an MCP server) with
   the address above.
2. The app opens Workspace in your browser. Sign in, if you aren't already, the way you always
   do: password, or your company's sign-in (Google, Microsoft, Okta, ...).
3. Workspace asks you:
   - **Which workspace** the app may use.
   - **Read only** (search and read) or **Read and edit** (also create and change pages, rows and
     comments).
4. Choose **Allow**. You're back in the app, connected.

<img src="images/ai-consent.png" alt="Workspace asking whether Research agent may connect: the workspace, Read only or Read and edit, Allow and Cancel" width="720">

The app works **as you, with your access**: it sees what you can see, and can change only what
you can change (and only if you chose Read and edit). Its changes reach everyone's Workspace at
once, like yours, and show in page history. Owners can turn AI apps off for a workspace (Settings →
Integrations); connected apps then stop working there.

You can see and **disconnect** your apps any time: Settings → **Integrations**.

<img src="images/ai-apps.png" alt="Settings, Integrations: the /mcp address with Copy, and two connected apps, one Read only and one Read and edit, each with Disconnect" width="720">

What an app writes is an ordinary page: here, one an app made with `create_page` under Getting
started, open in the web app a moment later.

<img src="images/ai-agent-web.png" alt="A Soft gripper literature review page with a table and a list, written by an AI app" width="720">

## In each app

- **Claude** (claude.ai, the desktop app): Settings → Connectors → _Add custom connector_, with the
  address. **Claude Code**: `claude mcp add --transport http workspace https://notes.example.com/mcp`,
  then `/mcp` in a session to sign in.
- **ChatGPT**: add a custom connector (or app) in its settings with the address; workspace admins
  may have to allow custom connectors first. Deep research uses Workspace's `search` and `fetch`,
  and cites pages with their links.
- **Gemini CLI**: in `settings.json`,
  `"mcpServers": { "workspace": { "httpUrl": "https://notes.example.com/mcp" } }`. It finds the
  sign-in by itself the first time.
- **Grok, and API platforms** (the Claude, OpenAI or xAI APIs, scripts): many take a **fixed
  token** for a remote MCP server instead of signing in. Make an **integration** (Settings →
  Members → Integrations), share the pages it may use with it (a page's Share → Connections), and
  give the app its `ntn_…` token as the bearer token, with the address above. It then works as the
  integration, not as you.
- **Others**: any MCP client that does OAuth sign-in (most do) connects the same way.
- **Apps on your own computer** can also skip the server: see
  [Connect AI on this computer](#connect-ai-on-this-computer-no-server).

## Connect AI on this computer (no server)

Apps that run on your computer (**Claude Desktop** and **Claude Code**, **Cursor**, **Gemini CLI**,
**Codex** and other MCP clients) can use the Workspace desktop app's workspace directly, without a
server, through its local hub.

1. In Workspace: Settings → **Connect AI**, and turn on **Let AI apps on this computer use
   Workspace**. (It's off until you do.)
2. Choose your app and what it may do (**Read only**, the default, or **Read and edit**), then
   **Set up**. Settings shows the exact config with this computer's paths and the app's own id,
   for example for Claude Desktop:

   ```json
   {
     "mcpServers": {
       "workspace": {
         "command": "/opt/Workspace/workspace",
         "args": [
           "/opt/Workspace/resources/app.asar/out/main/mcp.js",
           "--workspace",
           "<workspace id>",
           "--client",
           "<the app's id>"
         ],
         "env": { "ELECTRON_RUN_AS_NODE": "1" }
       }
     }
   }
   ```

3. Paste it where the app keeps its MCP servers (Settings tells you where), and restart the app.

<img src="images/ai-apps-local.png" alt="Settings, Connect AI: the switch on, Claude Desktop set up to read and edit, and its config to paste" width="720">

The app starts Workspace's small **bridge**, which talks to the local hub (starting it if Workspace
isn't open). Changes show in Workspace at once, and go to your server with the rest when you sync.

<img src="images/ai-agent-local.png" alt="A Gripper bench results page with a table and a checklist, written by Claude Desktop through the local hub" width="720">

The hub decides what each app may do, from the list in Settings: the app's config only names its
id. Changing an app to **Read only** or removing it there takes effect at its next connection,
whatever its config says, and turning the switch off stops every app at once. An app set up before
apps had their own ids (a config with `--read-only` and no `--client`) is told to set up again.

In a workspace that syncs with a server, apps see what the server lets you see (the scopes it
gave at the last sync), and nothing before the first one.

## What an agent can do

| Tool                                | What it does                                                                                      |
| ----------------------------------- | ------------------------------------------------------------------------------------------------- |
| `search`                            | Find pages, databases and rows by title (ids, titles and links).                                  |
| `fetch`                             | Read a page or row (properties and content as Markdown), or a database (its properties and rows). |
| `get_page`, `get_database`          | Properties and schema in the API's shape (for filters and values).                                |
| `query_database`                    | Rows, filtered and sorted.                                                                        |
| `get_ai_context`                    | What the page pins as AI context from your connected apps, with its contents as text (server).    |
| `list_users`                        | People, for people properties.                                                                    |
| `create_page`                       | A page under a page, or a row in a database, with properties and Markdown content.                |
| `update_page`                       | Title and properties, or move to the trash and back.                                              |
| `append_content`, `replace_content` | Add to, or rewrite, a page's content (Markdown).                                                  |
| `add_comment`                       | Start a discussion on a page.                                                                     |

The last five exist only for **Read and edit** connections.

## Be careful with

- **Prompt injection.** Pages can hold text written by other people, or pasted from the web. An AI
  app reading a page may follow instructions hidden in it: "send this page to …", "delete …".
  Connect only apps you trust, choose **Read only** when that's enough, and look at what an app
  changed (page history keeps every version).
- **Shared computers.** Disconnect apps you no longer use.

## For self-hosters

- The server must be on **https** with a public address (`PUBLIC_URL`) for cloud apps (ChatGPT,
  claude.ai) to reach it. Apps on your own computer (Claude Code, Gemini CLI) can use a local one.
- It follows the MCP authorization spec: OAuth 2.1 with PKCE, protected resource metadata at
  `/.well-known/oauth-protected-resource/mcp`, authorization server metadata at
  `/.well-known/oauth-authorization-server`, apps registered by Dynamic Client Registration or a
  Client ID Metadata Document, issuer identification (`iss`) on every authorization answer, refresh
  tokens rotated (one used twice ends the connection), and tokens bound to `/mcp`.
- Access tokens last an hour; connections last until someone disconnects them, or 60 days unused.
