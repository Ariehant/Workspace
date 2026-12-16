# Plugins: Workspace and other apps, both ways

Workspace speaks **MCP** (the Model Context Protocol) in both directions, and Settings → **Plugins**
holds both:

- **Apps that connect to Workspace.** ChatGPT, Claude, Gemini, Grok and other AI apps add
  Workspace as a connector, sign in as you, and work in your pages. That's the
  [AI agents guide](agents.md).
- **Apps Workspace connects to.** GitHub, Slack, Drive, Jira, an issue tracker, an AI app or another
  Workspace: anything with an MCP server. Its tools become a **Call a plugin** step in buttons and
  automations. That's this guide.

The two sides are the same protocol, so one page manages both. Everything runs **on your server**,
so you can set it up from the web app on any computer. You don't need the desktop app, and you
don't need an SSH tunnel.

<img src="images/plugins.png" alt="Settings, Plugins: the MCP address for AI apps, then two plugins (Issue tracker, with its tools and one turned off, and Lab archive), both connected" width="720">

## Add a plugin

Owners and admins: Settings → **Plugins** → _Apps Workspace connects to_ → **Add a plugin**.

1. **Name** it, and give its **MCP server's address**: the app's docs give it, usually ending in
   `/mcp`.
2. Choose how it **signs in**:
   - **Its own sign-in (OAuth).** Most hosted MCP servers use this. **Add and sign in** opens the
     app in a new tab. Sign in there and allow Workspace, then come back: the plugin shows
     **Connected** and lists its tools. Workspace registers itself with the app as it signs in
     (OAuth dynamic client registration, which MCP servers with a sign-in support), with the
     redirect address `https://<your server>/api/plugins/oauth/callback`.
   - **An API key or token.** A header name (usually `Authorization`) and its value (for example,
     `Bearer …`).
   - **Nothing.** Only for a server that's open (one on your own network, say).
3. Choose **who may use it**: owners and admins only (the default), or members too.

Then, for each plugin:

- **Tools.** Turn off any tool you don't want used. Tools that can change things in the other app
  are marked.
- **Sign in** or **Refresh.** Sign in again, or list its tools again.
- **Remove.**

Members see the plugins and whether they may use them. They don't see the addresses or anything
about how a plugin signs in.

From the **desktop app**, Sign in opens your default browser. Sign in to Workspace there too, if
you aren't already, as the sign-in is tied to that browser.

## Use it in a button or an automation

Add a step: **Call a plugin**. Choose the plugin and the tool, then for each of the tool's
arguments:

- **Text** that you type;
- **Page title**, **Page content** (as Markdown) or **Link to the page**;
- a **property** of the row (for database buttons and automations);
- or **Leave out**.

Then choose what happens to **its answer**:

- it **isn't kept**;
- it **is added to the page** (as Markdown);
- or it **goes into a property** of the row (text, URL, email, phone, number or checkbox).

<img src="images/plugin-step.png" alt="Editing a button: the step Call a plugin, Issue tracker, Create an issue, with title from the page title, body from the page content, label bug, and the answer added to the page" width="720">

Pressed, the button files the page as an issue, and the tracker's answer is added below it:

<img src="images/plugin-answer.png" alt="A page, Gripper slips on wet parts, with its File as an issue button and the answer added below: Filed as issue #42 (bug)" width="720">

In an automation, the same step runs when the automation does: a page added, a property changed, a
button property pressed, or on a schedule. A scheduled run has no page, so it only sends typed
values.

### Who it runs as

- A **button** runs as **the person who presses it**, with their access. They must be able to edit
  the page, and be allowed that plugin.
- An **automation** runs as **the person who made it**. Its edits show as the automation's, as its
  other edits do. If its maker may no longer use the plugin, the step fails and they're told.
- A tool that's turned off, or a plugin that was removed, makes the step fail with a message. It
  never runs quietly.

What the step sends goes to the other app. Only send what that app should see.

## Examples

| Plugin                 | A button or automation that…                                                              |
| ---------------------- | ----------------------------------------------------------------------------------------- |
| An issue tracker       | Files a page as an issue (title, content), and adds the issue's number to the page        |
| Chat (Slack, Teams…)   | Posts a row's title and link to a channel when its Status becomes _Ready for review_      |
| GitHub                 | Opens an issue from a bug report row; puts the issue's link in the row's _Issue_ property |
| An AI app's MCP server | Sends a page's content to be summarized or translated, and adds the answer to the page    |
| Another Workspace      | Searches a second server's workspace (an archive, another team) from a button             |

## For self-hosters

- **Network rules.** The server calls plugins with the same rules as webhooks:
  - https only;
  - every address a name resolves to is checked, and the connection goes to the address that was
    checked;
  - loopback, private, link-local and cloud-metadata addresses are refused, for redirects too;
  - timeouts, and at most 10 MB read.

  For MCP servers on your own network, set `PLUGIN_ALLOW_PRIVATE=true`, and `PLUGIN_ALLOW_HTTP=true`
  for plain http.

- **Stored sign-ins.** API keys and OAuth tokens are stored on the server. Set `SECRETS_KEY` (at
  least 32 characters, for example from `openssl rand -base64 32`) to seal them with AES-256-GCM.
  Keep it with your backups: without it, or with another key, plugins have to be signed in again.
  Without `SECRETS_KEY` they're stored as given, as webhook secrets are.
- **OAuth.** The server follows the MCP authorization spec as a client: protected-resource and
  authorization-server discovery, dynamic client registration, PKCE, and refresh. An app whose
  sign-in needs a client registered by hand isn't supported yet: use an API key, if it offers one.
  - A sign-in must come back to **the browser that started it**, which keeps its state in a cookie.
    It's used once, within 10 minutes.
  - The sign-in page the app names must be https.
  - So a sign-in link sent to someone else can't connect their account to your workspace.
- **Desktop-only workspaces** (no server) skip plugin steps, and tell you so: plugins are reached
  through a server.

## Be careful with

- **What you send.** A plugin step sends what you choose (a page's content, say) to another app.
- **Prompt injection.** A tool's answer is text from another app. When it's added to a page, it's an
  ordinary page edit you can undo from page history, but an AI app reading that page later may
  follow instructions hidden in it.
- **Tools that change things.** A button or automation can only use tools that are on. Turn off
  the ones you don't need.
