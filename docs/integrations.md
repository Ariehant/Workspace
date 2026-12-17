# Integrations: Workspace and your other apps

Integrations work like ChatGPT's or Claude's connectors, in both directions:

- **Apps Workspace connects to.** GitHub, Slack, Google Drive, Linear, Notion, Jira and
  Confluence, Asana, Sentry, another Workspace, or any app with an MCP server. Owners and admins
  turn an app on; then **each person connects their own account**. Connected apps work inside
  Workspace in four places: link previews, `/` insert, Quick find, and buttons and automations.
  **Gmail and Outlook** bring your mail into the Inbox, several accounts each
  ([below](#mail-gmail-and-outlook-in-the-inbox)). That's this guide.
- **Apps that connect to Workspace.** ChatGPT, Claude, Gemini, Grok and other AI apps add
  Workspace as a connector, sign in as you, and work in your pages. That's the
  [AI agents guide](agents.md).

Both are in one place: Settings → **Integrations**. Everything runs **on your server**, so it
works from the web app on any computer. You don't need the desktop app or an SSH tunnel.

<img src="images/integrations.png" alt="Settings, Integrations: an issue tracker and another Workspace, connected; Linear, turned on but not connected yet; then the directory of apps to turn on" width="720">

## Turn on an app (owners and admins)

Settings → **Integrations** → _Turn on more apps_ lists the directory. Press **Turn on** on an app.
Each one comes with its vendor's MCP address, which you can change under its settings, as vendors
sometimes move them.

How an app signs people in decides what you do when you turn it on:

| Apps                                                     | Signs in with                     | When you turn it on                                                                      |
| -------------------------------------------------------- | --------------------------------- | ---------------------------------------------------------------------------------------- |
| Linear, Notion, Jira & Confluence, Asana, Sentry         | Its own sign-in (OAuth)           | Nothing more: Workspace registers itself with the app when someone first connects        |
| Slack, Google Drive, Gmail, Outlook                      | Its own sign-in, with your client | Register Workspace with the app once, and paste its **client ID and secret** (see below) |
| GitHub                                                   | A token per person                | Nothing more: each person pastes a personal access token of their own                    |
| Another Workspace                                        | Its own sign-in (OAuth)           | Give that server's MCP address (`https://<its address>/mcp`)                             |
| **Add an app by its MCP address** (any other MCP server) | OAuth, a token, or nothing        | A name, its address, how people connect, and optionally an OAuth client you registered   |

For each app turned on, **Settings** (the sliders button) has:

- **Who may use it:** everyone (members), or owners and admins only. Guests never can.
- **Its MCP address.**
- **Its OAuth client**, for apps that sign in with one.
- **Tools.** Turn off any tool you don't want used. Tools that can change things in the other app
  are marked. Tools are listed once someone connects.
- **Turn off**, which removes the app and everyone's connection to it.

### Registering Workspace with Slack or Google

Slack and Google don't let apps register themselves, so an admin does it once per workspace:

- **Slack:** create a Slack app at api.slack.com/apps, add the redirect address under
  _OAuth & Permissions_, and paste its client ID and secret.
- **Google Drive:** in Google Cloud, create an OAuth client (a web application) with the redirect
  address, and paste its client ID and secret.

The redirect address is shown next to the fields: `https://<your server>/api/plugins/oauth/callback`.
The client secret is stored sealed on the server and never shown again; leave it empty to keep it
when changing other settings. You can supply your own client for any OAuth app the same way,
instead of letting Workspace register itself.

## Connect your account (everyone)

Each app turned on shows whether **you** are connected:

- **Connect** opens the app's sign-in in a new tab. Sign in there and allow Workspace, then come
  back: it shows **Connected** and how many tools it has.
- For a **token** app (GitHub), paste your token and press Connect. GitHub's comes from Settings →
  Developer settings → Personal access tokens.
- **Disconnect** forgets your account. Nobody else's connection changes.

Connections are **per person**. Your connection is used for what you do; it isn't shared with
anyone else in the workspace, and an admin can't use it. Members don't see an app's address or
anything about its client.

From the **desktop app**, Connect opens your default browser. Sign in to Workspace there too, if
you aren't already: the sign-in is tied to that browser.

## Mail: Gmail and Outlook in the Inbox

Gmail and Outlook bring your mail into Workspace's **Inbox**: read it, reply, write new mail,
archive, and mark it read or unread. Connect **as many accounts as you like** (a work and a
personal Gmail, an Outlook.com and a Microsoft 365 account) and read them together in one list,
newest first, or one at a time. Each thread is marked with its account: a coloured dot and the
app's logo.

<img src="images/mail.png" alt="The Mail screen: All inboxes, two Gmail accounts and an Outlook account on the left, their threads together in the middle, each marked with its account, and an open conversation on the right" width="720">

**Accounts are managed here, in Settings → Integrations, and only here.** The Inbox shows the
accounts connected here; its **Add account** button brings you to this page.

- **Connect** on Gmail or Outlook opens Google's or Microsoft's sign-in in a new tab. Choose the
  account, allow Workspace, and come back.
- **Add account** connects another one of the same app.
- Each account has its own **Disconnect**. **Sign in again** appears when an account needs it
  (you changed its password, say, or removed Workspace's access in your Google or Microsoft
  account).
- Accounts are **per person**, like every connection: nobody else in the workspace, admins
  included, can read your mail.

<img src="images/mail-accounts.png" alt="Settings, Integrations: Gmail connected with two accounts and Outlook with one, each with its own Disconnect" width="720">

In the Inbox, **Notifications** and **Mail** are two tabs. Mail shows the latest threads of all
your accounts, or one; **Open Mail** (or a thread) opens the Mail screen, with all inboxes and each
account on the left, search, **New message**, and Reply, Reply all, Archive and Mark as unread on
a conversation. A reply goes from the account the mail came to; a new message from the account
you choose.

<img src="images/mail-inbox.png" alt="The Inbox's Mail tab: All, then each account, and the latest threads marked with their account" width="420">

Mail from other people is shown safely: HTML mail runs no scripts and opens links in your browser,
and pictures from the web stay hidden until you choose **Show pictures from the web**, so a sender
can't tell when you read their mail. Attachments aren't shown yet; open the mail in Gmail or
Outlook for those.

### Turning on Gmail and Outlook (owners and admins)

Google and Microsoft don't let apps register themselves, so an admin registers Workspace once and
pastes its client ID and secret when turning the app on. The redirect address for both is shown
next to the fields: `https://<your server>/api/mail/oauth/callback` (not the one other apps use).

- **Gmail:** in Google Cloud, enable the **Gmail API**, set up the OAuth consent screen, and create
  an OAuth client (a web application) with the redirect address. Workspace asks for
  `gmail.modify`, to read, send, archive and mark read (it never deletes mail). Google calls it a
  _restricted_ scope: while the app is in _Testing_, add the people who'll use it as test users
  (up to 100). For more, or for anyone outside your Google Workspace organisation, Google wants the
  app verified. In a Google Workspace organisation, an _Internal_ app needs no verification.
- **Outlook:** in Microsoft Entra (portal.azure.com → App registrations), register an app for
  _accounts in any organizational directory and personal Microsoft accounts_, add the redirect
  address as a **Web** redirect, and create a client secret. Workspace asks for `Mail.ReadWrite`,
  `Mail.Send`, `User.Read` and `offline_access`. Some Microsoft 365 organisations need an admin to
  consent once.

The server reaches `oauth2.googleapis.com` and `gmail.googleapis.com` for Gmail, and
`login.microsoftonline.com` and `graph.microsoft.com` for Outlook. Mail is read from them as
you open it; Workspace doesn't keep a copy of anyone's mail.

## Use it in your pages

### Link previews

Paste a link from an app you've connected and it becomes a card straight away, read through that
app, so it shows the real title and a line of it, private ones too. On a line of its own it's a
card; inside a sentence, a mention. No menu to pick from; **Undo** keeps the plain link. Each time
the page opens, the card is read again, so a renamed Doc or a closed issue shows as it is now.

Every app in the directory knows its links:

- **GitHub:** issues, pull requests, commits and repositories;
- **Google Drive:** Docs, Sheets, Slides, Forms and Drive files;
- **Linear:** issues;
- **Notion:** pages;
- **Jira & Confluence:** Jira issues and Confluence pages;
- **Asana:** tasks;
- **Sentry:** issues;
- **Slack**, and any other link of a connected app, through the app's `fetch` tool when it has one;
- **another Workspace's** pages.

<img src="images/integration-preview.png" alt="A page with a link to another Workspace's page, shown as a preview card with that page's title and text" width="720">

It's only used when the app lists the tool for it and that tool only reads. Otherwise, or if the
app doesn't answer within 5 seconds, you get the ordinary web preview.

### `/` insert

Type `/` and choose **From an integration**, then search: all your apps at once, or one of
them. Pick what you want and it comes in as a card, with its title and a line of it. Or paste a
link in the dialog. There are no forms to fill in or tool names to know.

<img src="images/integration-insert.png" alt="Insert from your apps: Issue tracker chosen among All apps and Another Workspace, gripper searched, and three issues found, each with its line" width="720">

**Advanced: run one of an app's tools** is still there for those who want it: pick one of its
tools that only read, fill in its arguments, **Run**, and insert the answer as Markdown.

### Quick find

Quick find (`Ctrl+K`) also searches your connected apps and lists what they find under
**In your apps**, after your pages. A result opens in the browser.

<img src="images/integration-quick-find.png" alt="Quick find for gripper: a page under Best matches, then three issues from the issue tracker and a page from another Workspace under In your apps" width="720">

An app is searched when it has a search tool: the one the directory names for it (GitHub's issue
search, Linear's issue list), or any read-only tool called `search` that takes a `query`, the
convention ChatGPT's connectors and Workspace's own `/mcp` follow. Each app has 4 seconds; one
that's slower, or failing, is left out.

### Buttons and automations

Add a step: **Call an integration**. Choose the app and the tool, then for each of the tool's
arguments:

- **Text** that you type;
- **Page title**, **Page content** (as Markdown) or **Link to the page**;
- a **property** of the row (for database buttons and automations);
- or **Leave out**.

Then choose what happens to **its answer**: it **isn't kept**, it's **added to the page** (as
Markdown), or it **goes into a property** of the row.

<img src="images/integration-step.png" alt="Editing a button: the step Call an integration, Issue tracker, Create an issue, with title from the page title, body from the page content, label bug, and the answer added to the page" width="720">

Pressed, the button files the page as an issue, and the tracker's answer is added below it:

<img src="images/integration-answer.png" alt="A page, Gripper slips on wet parts, with its File as an issue button and the answer added below: Filed as issue #42 (bug), then related issues" width="720">

In an automation, the same step runs when the automation does: a page added, a property changed, a
button property pressed, or on a schedule. A scheduled run has no page, so it only sends typed
values.

## Whose account is used

- **Link previews, `/` insert and Quick find:** yours, and only apps you've connected.
- **A button:** the account of **the person who presses it**. If they haven't connected that app,
  the step fails and tells them: _Connect your … account in Settings → Integrations_. They must
  also be able to edit the page, and be allowed the app.
- **An automation:** the account of **the person who made it**, checked again on each run. Its
  edits show as the automation's.
- A tool that's turned off, or an app that was turned off, makes the step fail with a message. It
  never runs quietly.

`/` insert, Quick find and link previews only use tools that **only read**: they can't change
anything in the other app. Only buttons and automations can call tools that write.

## Examples

| App               | A button or automation that…                                                              |
| ----------------- | ----------------------------------------------------------------------------------------- |
| Linear or Jira    | Files a page as an issue (title, content), and adds the issue's key to the page           |
| Slack             | Posts a row's title and link to a channel when its Status becomes _Ready for review_      |
| GitHub            | Opens an issue from a bug report row; puts the issue's link in the row's _Issue_ property |
| Notion or Drive   | Pulls a spec's text into a meeting page with `/`, from a button on the template           |
| Another Workspace | Searches a second server's workspace (an archive, another team) from Quick find           |

## For self-hosters

- **Network rules.** The server calls apps with the same rules as webhooks:
  - https only;
  - every address a name resolves to is checked, and the connection goes to the address that was
    checked;
  - loopback, private, link-local and cloud-metadata addresses are refused, for redirects too;
  - timeouts, and at most 10 MB read.

  For MCP servers on your own network, set `PLUGIN_ALLOW_PRIVATE=true`, and `PLUGIN_ALLOW_HTTP=true`
  for plain http. The directory's apps need your server to reach their hosts
  (`mcp.linear.app`, `mcp.notion.com`, `api.githubcopilot.com`…).

- **Stored sign-ins.** Tokens, OAuth tokens and OAuth clients are stored on the server. Set
  `SECRETS_KEY` (at least 32 characters, for example from `openssl rand -base64 32`) to seal them
  with AES-256-GCM. Keep it with your backups: without it, or with another key, people have to
  connect again. Without `SECRETS_KEY` they're stored as given, as webhook secrets are.
- **OAuth.** The server follows the MCP authorization spec as a client: protected-resource and
  authorization-server discovery, dynamic client registration (or the client an admin gave),
  PKCE, and refresh.
  - A sign-in must come back to **the browser that started it**, which keeps its state in a cookie.
    It's used once, within 10 minutes.
  - The sign-in page the app names must be https.
  - So a sign-in link sent to someone else can't connect their account to yours.
  - `DOMAIN` must be the address people use, as it's in the redirect address.
- **Mail sign-ins** keep their refresh tokens sealed the same way, and follow the same
  browser-bound sign-in. A person can connect up to 20 mail accounts. When an account's access
  is removed, it's marked _Sign in again_ and the rest of the Inbox keeps working.
- **Desktop-only workspaces** (no server) skip integration steps, and tell you so: integrations
  are reached through a server.
- **Limits.** Per person, in bursts of up to 10: Quick find searches and link previews twice a
  second, and tools run from `/` once a second.

## Be careful with

- **What you send.** A step sends what you choose (a page's content, say) to another app.
- **Prompt injection.** An answer is text from another app. When it's added to a page, it's an
  ordinary page edit you can undo from page history, but an AI app reading that page later may
  follow instructions hidden in it.
- **Tools that change things.** A button or automation can only use tools that are on. Turn off
  the ones you don't need.

## Upgrading from Plugins

Integrations replaced Plugins (Phase 9). Plugins you'd added are still there, as custom apps under
_Your apps_. Their sign-in moved to the person who added them; everyone else connects their own.
