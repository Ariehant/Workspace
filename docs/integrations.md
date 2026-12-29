# Integrations: Workspace and your other apps

Integrations work like ChatGPT's or Claude's connectors, in both directions:

- **Apps Workspace connects to.** Google Workspace (Drive, Gmail, Docs, Sheets, Slides, Calendar,
  Chat, Tasks), Microsoft 365 (OneDrive, SharePoint, Teams, Outlook, Outlook Calendar, To Do,
  OneNote), GitHub,
  GitLab, Slack, Linear, Notion, Jira and Confluence, Asana, Sentry, Dropbox, Box, ClickUp,
  monday.com, Airtable, HubSpot, Hugging Face, another Workspace, or any app with an MCP server
  ([the list](#apps-in-the-directory)). Owners and admins
  turn an app on; then **each person connects their own account**, most of them with one
  **Sign in with …** button. Connected apps work inside Workspace in five places: chips for
  their links, `/` and `@` insert, AI context, Quick find, and buttons and automations.
  **Gmail and Outlook** bring your mail into the Inbox, several accounts each
  ([below](#mail-gmail-and-outlook-in-the-inbox)). That's this guide.
- **Apps that connect to Workspace.** ChatGPT, Claude, Gemini, Grok and other AI apps add
  Workspace as a connector, sign in as you, and work in your pages. That's the
  [AI agents guide](agents.md).

Both are in one place: Settings → **Integrations**. Everything runs **on your server**, so it
works from the web app on any computer. You don't need the desktop app or an SSH tunnel.

<img src="images/integrations.png" alt="Settings, Integrations, Your apps: an issue tracker and another Workspace, connected, with a tick on their icons; Linear, turned on but not connected yet" width="720">

## Turn on an app (owners and admins)

Settings → **Integrations** has two tabs: **Your apps** (the apps that are on, and whether you've
connected each) and **Browse**, the directory, under **Google Workspace**, **Microsoft 365** and
**More apps**. Browse opens first while no app is on. The search box finds an app by name, and
the category list narrows it (Docs and files, Mail and chat, Calendars and tasks, Projects,
Developer tools, Sales, Other workspaces). A blue tick marks an app with one-click sign-in.
Press **Turn on** on an app, and it moves to Your apps. Each one comes with its vendor's MCP address, which you can change under its settings,
as vendors sometimes move them.

<img src="images/integration-directory.png" alt="Settings, Integrations, Browse: the directory of apps under Google Workspace, Microsoft 365 and More apps, with a search box and a category list" width="720">

How an app signs people in decides what you do when you turn it on:

| Apps                                                                                             | Signs in with                              | When you turn it on                                                                      |
| ------------------------------------------------------------------------------------------------ | ------------------------------------------ | ---------------------------------------------------------------------------------------- |
| Linear, Notion, Jira & Confluence, Asana, Sentry, GitLab, Dropbox, ClickUp, monday.com, Airtable | Its own sign-in (OAuth)                    | Nothing more: Workspace registers itself with the app when someone first connects        |
| GitHub, Gmail, Outlook, Google Drive, Docs, Sheets, Slides, Calendar, Chat, Tasks                | **Sign in with browser**                   | Nothing more, with Workspace's built-in sign-in ([below](#sign-in-with-browser))         |
| Microsoft 365: OneDrive, SharePoint, Teams, Outlook Calendar, To Do, OneNote                     | **Sign in with Microsoft** (built-in only) | Nothing more; it needs the server's built-in Microsoft sign-in ([below](#microsoft-365)) |
| Slack, Box, HubSpot                                                                              | Its own sign-in, with your client          | Register Workspace with the app once, and paste its **client ID and secret** (see below) |
| Hugging Face                                                                                     | A token                                    | Each person pastes a read token                                                          |
| Another Workspace                                                                                | Its own sign-in (OAuth)                    | Give that server's MCP address (`https://<its address>/mcp`)                             |
| **Add an app by its MCP address** (any other MCP server)                                         | OAuth, a token, or nothing                 | A name, its address, how people connect, and optionally an OAuth client you registered   |

For each app turned on, **Settings** (the sliders button) has:

- **Who may use it:** everyone (members), or owners and admins only. Guests never can.
- **Its MCP address.**
- **Its OAuth client**, for apps that sign in with one.
- **Tools.** Turn off any tool you don't want used. Tools that can change things in the other app
  are marked. Tools are listed once someone connects.
- **Turn off**, which removes the app and everyone's connection to it.

### Sign in with browser

GitHub, Google (Drive and Gmail) and Microsoft (Outlook) sign in with **Workspace's own OAuth
apps**, registered as desktop apps: nobody pastes a client ID, secret or token. The browser
comes back to `http://127.0.0.1:<port>/callback` on the computer that started the sign-in, with
a fresh `state` and a PKCE code that only that sign-in can use, once.

- **Desktop app:** works with any server. The desktop opens a one-off listener on 127.0.0.1,
  the system browser signs in, and the desktop hands the one-time code to the server, which
  swaps it for tokens. The tokens stay on the server; the desktop never sees them.
- **Web app on this computer's server** (the one-click server, `PUBLIC_URL` on `127.0.0.1` or
  `localhost`): the browser comes back to the server directly.
- **Web app on a remote server:** the built-in sign-in can't come back there, so the app asks you
  to sign in from the desktop app, or an admin to bring your own OAuth app.

Each app asks only for what it uses: GitHub `repo`, `read:user` and `user:email` (GitHub has no
read-only scope for private repositories); Drive `drive.readonly`; Gmail `gmail.modify` (the
Inbox reads, replies and archives); Outlook `Mail.ReadWrite` and `Mail.Send`.

How the maintainers register these apps, and how a self-hoster uses their own, is in
[OAuth apps](oauth-apps.md).

### Bring your own OAuth app (Advanced / self-hosted)

Under an app's settings, **Bring your own OAuth app** takes a client ID and secret of your own,
for Slack (which doesn't let apps register themselves or come back to 127.0.0.1), for a server
with the built-in sign-in turned off, or to use your organization's own app:

- **Slack:** create a Slack app at api.slack.com/apps, add the redirect address under
  _OAuth & Permissions_, and paste its client ID and secret.
- **Google, Microsoft, GitHub:** create a web OAuth client with the redirect address, and paste
  its client ID and secret.

The redirect address is shown next to the fields: `https://<your server>/api/plugins/oauth/callback`.
The client secret is stored sealed on the server and never shown again; leave it empty to keep it
when changing other settings. Your own client always wins over the built-in one.

## Apps in the directory

| Family           | Apps                                                                                                                                                           | How Workspace reaches it                                                                             |
| ---------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| Google Workspace | Google Drive, Gmail, Google Docs, Google Sheets, Google Slides, Google Calendar, Google Chat, Google Tasks                                                     | Google's own MCP server for each app (Gmail: its mail API), each asking only for its read-only scope |
| Microsoft 365    | Outlook, OneDrive, SharePoint, Microsoft Teams, Outlook Calendar, Microsoft To Do, OneNote                                                                     | Microsoft Graph, by the server itself ([below](#microsoft-365))                                      |
| More apps        | GitHub, GitLab, Slack, Linear, Notion, Jira & Confluence, Asana, Sentry, Dropbox, Box, ClickUp, monday.com, Airtable, HubSpot, Hugging Face, another Workspace | The vendor's remote MCP server                                                                       |

**Google Docs, Sheets and Slides** read a file, but Google's servers for them can't list files: they
list your files through your **Google Drive** connection, so connect Drive too.

### Microsoft 365

Microsoft's own MCP servers are a preview for Copilot customers, so Workspace serves the Microsoft
365 apps' tools itself, calling Microsoft Graph as you. They work like any other app: chips for
their links, `/` and `@` insert, drill-down, AI context, Quick find, buttons and automations.
Every tool only reads, and each app asks only for its own permission, none of which needs an
admin's consent:

| App              | Permission (besides `User.Read`, `offline_access`)         | What you get                                                                  |
| ---------------- | ---------------------------------------------------------- | ----------------------------------------------------------------------------- |
| OneDrive         | `Files.Read.All`                                           | My files, Shared with me, folders, search; Word, Excel and PowerPoint as text |
| SharePoint       | `Sites.Read.All`                                           | Sites you follow (or search), their libraries and folders, their pages' text  |
| Microsoft Teams  | `Team.ReadBasic.All`, `Channel.ReadBasic.All`, `Chat.Read` | Your teams and their channels (as links), your chats and their messages       |
| Outlook Calendar | `Calendars.Read`                                           | Your calendars, the next two weeks' events, search, an event's notes          |
| Microsoft To Do  | `Tasks.Read`                                               | Your lists and their open tasks                                               |
| OneNote          | `Notes.Read`                                               | Notebooks, sections, pages and their text                                     |

Teams channel messages need `ChannelMessage.Read.All`, which an admin must consent to, so they
aren't read: a channel goes in as a link. The Microsoft 365 apps sign in **only** with the server's
built-in Microsoft sign-in; a server without one shows them as _Needs this server's Microsoft
sign-in_ ([for self-hosters](#for-self-hosters)).

## Connect your account (everyone)

Each app turned on shows whether **you** are connected:

- **Sign in with GitHub** (or Google, Microsoft), or **Connect** for apps with their own sign-in,
  opens the sign-in in your browser. Allow Workspace there, then come back: it shows
  **Signed in as you@example.com ✓**, the account the app vouched for.
- **Use a token instead (Advanced)** is still there for apps that take one (a GitHub personal
  access token, say).
- **Disconnect & revoke** forgets your account and asks the app to revoke Workspace's access
  (Google, GitHub, and MCP apps that offer it; Microsoft has no way to, so the notice tells you to
  remove it in your Microsoft account's settings). Nobody else's connection changes.

**Whose account it is.** An account is linked only with an email the app says is **verified**
(an unverified one is refused), and an app account can belong to one person in the workspace:
if someone else has already connected it, connecting it again is refused. Apps that don't share
an email are linked by their account id.

Connections are **per person**. Your connection is used for what you do; it isn't shared with
anyone else in the workspace, and an admin can't use it. Members don't see an app's address or
anything about its client.

From the **desktop app**, built-in sign-ins come back to the desktop itself. For other apps,
Connect opens your default browser; sign in to Workspace there too, if you aren't already: the
sign-in is tied to that browser.

### Activity

Settings → Integrations → **Activity** lists what your connected apps were used for: each
sign-in, disconnect and revoke, and each time their data was read (searches, previews, and
reads for AI apps, a line a minute). Owners and admins can tick **Everyone's**. Lines are kept
180 days.

<img src="images/integrations-activity.png" alt="Settings, Integrations, Activity: searches and previews of the issue tracker and another Workspace, and the sign-in to another Workspace, each with its time" width="720">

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

### Chips for links

Paste a link from an app you've connected and it becomes a **chip** straight away: the app's logo
and the real title, read through that app, private ones too. Hover it for a card with a line of
it; click to open it in the app. No menu to pick from; **Undo** keeps the plain link, and
**Paste as** → Bookmark still makes a big card.

<img src="images/integration-chip.png" alt="A chip for issue #40 in a page, and its hover card: the title, Item, issues.example.com, click to open" width="720">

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

A **bookmark** of such a link is read the same way:

<img src="images/integration-preview.png" alt="A page with a link to another Workspace's page, shown as a preview card with that page's title and text" width="720">

It's only used when the app lists the tool for it and that tool only reads. Otherwise, or if the
app doesn't answer within 5 seconds, you get the ordinary web preview.

### `/` and `@` insert

Type `/` and choose **From your apps**: a small search box at the cursor, with a pill for each
app (**All**, Drive, Notion, GitHub, Mail, …). Every app is searched at once and the results come
grouped by app, each one an icon, a title and a line. **↑↓** to choose, **Enter** to put a chip
in the text, **Tab** for the next app, **Esc** to close. A link pasted in the box shows what it
is. There are no forms to fill in or tool names to know.

<img src="images/integration-insert.png" alt="From your apps: gripper searched with the Issue tracker pill chosen among All and Another Workspace, and three issues, each with its line" width="720">

Typing `@` and two letters also lists what your apps find, under **From your apps**, after
people, pages and dates.

### Drill down into an app

Every app can be opened level by level, the way Google Chat's smart chips work. Choose an app's
pill (or type `@` and its name, such as `@github`, and pick **GitHub ›**) and the box shows its
first level. Then:

- **→** or **Tab** opens the chosen thing (or click its **›**). **Enter** on a category, such as
  _Branches_, opens it too.
- **←**, **Shift+Tab**, or **Backspace** in an empty box goes back up. The breadcrumb above the
  list (`GitHub › AReX-Drone › Branches`) shows where you are, and clicking a part of it goes
  back there.
- Typing narrows the level you're in.
- **Enter** tags the chosen thing at whatever level you've stopped (a repository, a branch, a
  folder, a label), and **Shift+Enter** pins it as [AI context](#ai-context).

<img src="images/integration-drilldown.png" alt="The insert box opened from @github, at GitHub › AReX-Drone › Branches: main, pid-tuning and gps-failsafe, each with a › to open it, and the keys below" width="720">

<img src="images/integration-onedrive.png" alt="The insert box opened from @onedrive, at OneDrive › My files › Gripper v3: the CAD and Firmware folders, each with a › to open it, then its Word, PowerPoint and Excel files" width="720">

| App                                | Levels                                                                                                                |
| ---------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| GitHub                             | Your repositories → Branches, Issues, Pull requests, Commits, Files → a branch's commits and files → folders → a file |
| Google Drive                       | My Drive, Shared with me → folders → files                                                                            |
| Notion                             | Pages → child pages and databases → a database's rows                                                                 |
| Gmail / Outlook                    | Accounts (when you have more than one) → labels or folders → threads → messages                                       |
| Google Docs / Sheets / Slides      | Documents, spreadsheets or presentations (from Drive) → a spreadsheet's sheets, a presentation's slides               |
| Google Calendar / Outlook Calendar | Calendars → upcoming events                                                                                           |
| Google Chat                        | Spaces and chats → messages                                                                                           |
| Google Tasks / Microsoft To Do     | Lists → tasks                                                                                                         |
| OneDrive                           | My files, Shared with me → folders, as deep as they go → files                                                        |
| SharePoint                         | Sites → libraries → folders → files; pages                                                                            |
| Microsoft Teams                    | Teams → channels; chats → messages                                                                                    |
| OneNote                            | Notebooks → sections → pages                                                                                          |
| Slack                              | Channels → messages → a thread's replies                                                                              |
| Jira & Confluence                  | Sites → Jira projects → issues; Confluence spaces → pages → pages inside, as deep as they go                          |
| Airtable                           | Bases → tables → records                                                                                              |
| Dropbox                            | Folders, as deep as they go → files                                                                                   |
| Another Workspace                  | Pages → pages and databases inside → a database's rows                                                                |
| Any other app                      | From its own tools (below)                                                                                            |

**Any other app**, including one added by its MCP address, is opened from its tools alone. Its
read-only tools that list things and need nothing (`list_teams`, `list_projects`) are its first
level. A thing you open shows the lists its fields fill: a team's `id` fills `list_issues`'s
`teamId`, so a team opens into _Issues_. A page opens into the pages inside it (`parent_id`), but an
issue doesn't open into its team's other issues. A thing is read for AI context with a
`get_<thing>` tool. The directory's apps add hints where their tools are known, and if an app
renames its tools, this takes over.

A drilled-to chip shows what it's in (`AReX-Drone › main`), and its hover card shows the whole
path. An AI app reading the page's AI context gets the path too, and contents that suit the level:

- a file or a thread: its text;
- a branch or a repository: its latest commits;
- a folder, a label or a database: what is in it, as a list.

Only tools the app marks as read-only are used to browse, and only ones that are on. A category
whose tool the app doesn't list, or that an admin turned off, isn't shown. Each level is read with
your own connection, and browsing shows as **Browsed** in [Activity](#activity).

### AI context

In the same box, **Shift+Enter** pins the thing to the page's **AI context** instead: a row of
pills above the page. An AI app connected with [Connect AI](agents.md) reads the page's pills
with its `get_ai_context` tool, as the person asking and with **their** connections, so it only
gets what they could open themselves, and each read is in their Activity. Only what each thing is
(its app, title and link) is kept in the page, never its contents. Remove a pill with its ×.

<img src="images/ai-context.png" alt="A page with an AI context row above it holding one pill, #41 Wash station leaves water on parts" width="720">

### Developer tools

Running one of an app's tools by hand, with its raw arguments, is under that app's settings →
**Developer tools** (collapsed), for owners and admins: only tools that read, arguments as JSON,
the answer shown as it came.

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

- **Chips, link previews, `/` and `@` insert and Quick find:** yours, and only apps you've
  connected. **AI context:** the account of whoever's AI app reads the page.
- **A button:** the account of **the person who presses it**. If they haven't connected that app,
  the step fails and tells them: _Connect your … account in Settings → Integrations_. They must
  also be able to edit the page, and be allowed the app.
- **An automation:** the account of **the person who made it**, checked again on each run. Its
  edits show as the automation's.
- A tool that's turned off, or an app that was turned off, makes the step fail with a message. It
  never runs quietly.

Chips, insert, AI context, Quick find and link previews only use tools that **only read**: they
can't change anything in the other app. Only buttons and automations can call tools that write.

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
  (`mcp.linear.app`, `mcp.notion.com`, `api.githubcopilot.com`, `*mcp.googleapis.com`,
  `graph.microsoft.com`…).

- **Stored sign-ins.** Tokens, OAuth tokens and OAuth clients are stored on the server, always
  sealed with AES-256-GCM. The key is `SECRETS_KEY` (at least 32 characters, for example from
  `openssl rand -base64 32`), or, without it, a random key the server makes on first start in
  `.secrets-key` in its files folder (readable only by the server). Keep that key with your
  backups: without it, or with another key, people have to connect again. Sign-ins stored before
  this release in plain text are sealed when the server starts.
- **Built-in sign-in.** The release image has Workspace's OAuth apps built in. Set
  `BUILTIN_OAUTH_<GOOGLE|MICROSOFT|GITHUB>_CLIENT_ID` and `_CLIENT_SECRET` to use your own
  desktop-type apps instead, or `BUILTIN_OAUTH=off` to turn the built-in sign-in off (people then
  need an app's own sign-in or your OAuth client). See [OAuth apps](oauth-apps.md).
  - **Google Workspace apps** need their MCP service turned on in the Google Cloud project of the
    OAuth client they sign in with: `docsmcp`, `sheetsmcp`, `slidesmcp`, `calendarmcp`, `chatmcp`
    and `tasksmcp.googleapis.com`, besides `drivemcp` for Drive.
  - **Microsoft 365 apps** sign in only with the built-in Microsoft sign-in. With your own
    `BUILTIN_OAUTH_MICROSOFT_*` app, add the delegated permissions in the table
    [above](#microsoft-365) to it.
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
- **Limits.** Per person, in bursts of up to 10: searches, previews and AI context reads twice a
  second, and tools run from Developer tools once a second.
- **What the browser gets.** The app's pages get titles, lines and links. Tool schemas are only
  served to the Developer tools and the automation editor; tokens never leave the server. The
  `connected` routes need a signed-in session, Workspace's own client header, and an `Origin`
  that is the server's own.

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
