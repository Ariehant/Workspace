<div align="center">

<img src="apps/desktop/build/icon.png" width="96" alt="Workspace icon">

# Workspace

### Your notes, docs, databases and calendar, in one app that keeps your work on your computer.

Everything you'd do in Notion, offline first, synced through a server you own when you want one.
No account, no tracking, no AI built in: connect the AI app you already use, if you want one.

[![Download for Windows](https://img.shields.io/badge/Download-Windows%2010%20%7C%2011-0078D4?style=for-the-badge&logo=windows&logoColor=white)](https://github.com/Ariehant/Workspace/releases)
[![Download for Ubuntu](https://img.shields.io/badge/Download-Ubuntu%2024.04%2B-E95420?style=for-the-badge&logo=ubuntu&logoColor=white)](https://github.com/Ariehant/Workspace/releases)
[![Download for macOS](https://img.shields.io/badge/Download-macOS%2012%2B-000000?style=for-the-badge&logo=apple&logoColor=white)](https://github.com/Ariehant/Workspace/releases)
[![Download for Android](https://img.shields.io/badge/Download-Android%208%2B-34A853?style=for-the-badge&logo=android&logoColor=white)](https://github.com/Ariehant/Workspace/releases)

[![Latest release](https://img.shields.io/github/v/release/Ariehant/Workspace?include_prereleases&sort=semver&label=release)](https://github.com/Ariehant/Workspace/releases)
[![CI](https://github.com/Ariehant/Workspace/actions/workflows/ci.yml/badge.svg?branch=main&event=push)](https://github.com/Ariehant/Workspace/actions/workflows/ci.yml?query=branch%3Amain)
[![License: AGPL-3.0](https://img.shields.io/badge/license-AGPL--3.0-blue)](LICENSE)

[What it does](#what-it-does) · [Download](#download) · [Get started](#get-started) ·
[Coming from Notion](#coming-from-notion) · [Your data](#your-data-stays-yours) ·
[Help](#help) · [For developers](#for-developers)

<br>

<img src="docs/images/editor.png" alt="A page in Workspace: headings, a checklist, a Mermaid diagram and a table" width="900">

</div>

## Two apps, one workspace

- **Workspace** holds your pages and databases: notes, docs, wikis, projects, tasks, trackers.
  It works fully on its own, offline, and saves everything on your computer as you type.
- **Workspace Calendar** shows the dates in your databases as a calendar, beside Google
  Calendar, CalDAV accounts (Nextcloud, Fastmail, iCloud) and subscribed calendars.
- **Your own server** (optional) syncs your computers, lets your team work together in real
  time, publishes pages to the web, and serves the same app in a browser.
- **On your phone,** the Android and iOS apps open your server's workspace, keep what you've
  opened for when you're offline, and take **Share → Workspace** from other apps. The browser
  works on a phone too.

Both apps run on **Windows 10 and 11**, **Ubuntu 24.04 and later** and **macOS 12 and later**
(one download for Intel and Apple Silicon), and update themselves (on a Mac, they tell you when a
new version is out). The phone app needs **Android 8** or **iOS 16** and later.

## What it does

### Write anything

Type `/` for any block: headings, to-dos, toggles, callouts, tables, code in ~190 languages,
Mermaid diagrams, equations, images, video, PDFs, embeds from YouTube, Figma or Google Docs,
and more. Markdown shortcuts work as you type. Drag blocks around, make columns, mention people,
pages and dates, set reminders, and present a page as slides.

<table>
<tr>
<td width="50%"><img src="docs/images/slash-menu.png" alt="The slash menu open under a code block"><br><b>Slash menu</b> for every block type</td>
<td width="50%"><img src="docs/images/comments.png" alt="A comment thread on highlighted text"><br><b>Comments</b> on text, with mentions</td>
</tr>
</table>

### Organise it in databases

Tables, boards, lists, galleries, calendars, timelines, charts and forms over the same data.
Over 20 property types, Notion's formula language, relations and rollups, sub-items and
dependencies, filters, sorts and groups, templates (repeating ones too) and automations that
run when a page is added, a property changes or on a schedule.

**My tasks** gathers the rows assigned to you from every database, by due date. Search inside a
page and its sub-pages, and move, tag or trash several pages at once. A **dashboard** can show
several databases, tasks and issues together, under one filter ("Assigned to me", "Not done")
matched in each by property name.

<table>
<tr>
<td width="50%"><img src="docs/images/my-tasks.png" alt="My tasks: rows assigned to you, grouped Overdue, Today, Next 7 days, Later and No date"><br><b>My tasks</b> from every database</td>
<td width="50%"><img src="docs/images/search-in-page.png" alt="Quick find limited to a page and its sub-pages"><br><b>Search in this page</b> and its sub-pages</td>
</tr>
<tr>
<td width="50%"><img src="docs/images/dashboard-shared.png" alt="A dashboard of Tasks with a count, a chart and a widget of the Issues database, all under one filter: Assigned to me, Not done"><br>One <b>dashboard</b> over tasks and issues, one filter</td>
<td width="50%"></td>
</tr>
</table>

<table>
<tr>
<td width="50%"><img src="docs/images/board.png" alt="A board view grouped by status"><br><b>Boards</b>, grouped by status</td>
<td width="50%"><img src="docs/images/timeline.png" alt="A timeline of projects above a table of tasks"><br><b>Timelines</b> and related tables</td>
</tr>
<tr>
<td><img src="docs/images/row-layout.png" alt="A project page with its properties pinned under the title and its tasks listed as a section"><br><b>Row pages</b> with their related pages</td>
<td><img src="docs/images/automations.png" alt="An automation that sets a date, notifies and calls a webhook"><br><b>Automations</b> and buttons</td>
</tr>
</table>

### See it on a calendar

Workspace Calendar turns your databases' dates into a fast, keyboard-first calendar: day, week,
month and agenda views. Drag to create, move and resize events, and get notified before they
start. Your Google, CalDAV and subscribed calendars sit beside them.

<table>
<tr>
<td width="50%"><img src="docs/images/calendar-app-week.png" alt="Workspace Calendar's week view: a robotics lab's meetings and tasks from a Workspace database, beside a holidays calendar"><br><b>Week view</b> of your databases</td>
<td width="50%"><img src="docs/images/calendar-app-month.png" alt="Workspace Calendar's month view with the lab's events, a deadline and holidays"><br><b>Month view</b>, with other calendars beside</td>
</tr>
</table>

### Work together

Connect to your server and invite people: members, guests, groups and teamspaces, sharing per
page, **row and field permissions** (people see only the rows assigned to them, without the
fields you hide, enforced by the server), **encrypted teamspaces** (pages sealed on members'
devices: your server stores only what it can't read), live cursors, comments and suggested edits, an inbox for mentions and reminders (and your
Gmail and Outlook accounts, together or one at a time), and pages published to the web. Sign in with a password or your organisation's single sign-on. The same
workspace opens in a browser and in the [phone apps](docs/mobile.md), and edits made offline
merge cleanly when you're back.

<table>
<tr>
<td width="50%"><img src="docs/images/permissions-dialog.png" alt="The Permissions dialog of a database: rows by Owner, Cost hidden from others"><br><b>Permissions</b> per database</td>
<td width="50%"><img src="docs/images/permissions-restricted.png" alt="A viewer's table with only their row and no Cost column"><br>What a <b>restricted</b> teammate sees</td>
</tr>
</table>

Teammates can join a workspace on your computer over SSH, even with no domain, or through a VPS
of yours: they paste an invite code, and their app lists it by name and owner ("Lab · Ada's
workspace") under **Team shared connections & workspaces**. Files go in order: your changes
first, a file someone opens next, then the rest oldest first, with the queue and its progress in
Settings → Sync.

### Bring your AI and your other apps

There's no AI inside Workspace. If you want one, ChatGPT, Claude, Gemini, Grok and other MCP apps
can connect with your sign-in, to the workspace you choose, read only or read and edit. AI apps
on your computer (Claude Desktop, Cursor and others) connect without a server, from Settings →
**Connect AI**.

The other way round, Workspace connects to your other apps, each person with their own account,
most with one **Sign in with browser** button:

- **Google Workspace:** Drive, Gmail, Docs, Sheets, Slides, Calendar, Chat and Tasks.
- **Microsoft 365:** Outlook, OneDrive, SharePoint, Teams, Outlook Calendar, To Do and OneNote.
- **More apps:** GitHub, GitLab, Slack, Linear, Notion, Jira & Confluence, Asana, Sentry,
  Dropbox, Box, ClickUp, monday.com, Airtable, HubSpot, Hugging Face, another Workspace, or any
  app with an MCP server.

Their links become chips; `/` and `@` search them all at once, and open any app level by level
(`@onedrive` → My files → a folder → a file; Slack channels → threads; a sheet's tabs) to tag the
exact thing. Things from them can be pinned as AI context for your AI app, Quick find searches
them, and buttons and automations call them. Owners choose which of an app's tools may be used, an Activity list
shows what was read, and Disconnect revokes access at the app.

<table>
<tr>
<td width="50%"><img src="docs/images/ai-consent.png" alt="Workspace asking whether Research agent may connect, with Read only or Read and edit"><br>An AI app <b>asks to connect</b>: you choose the access</td>
<td width="50%"><img src="docs/images/integration-insert.png" alt="From your apps: gripper searched across an issue tracker and another Workspace, three issues found, each with one line"><br><b>From your apps</b>: every app searched at once, a chip inserted</td>
</tr>
<tr>
<td width="50%"><img src="docs/images/integration-directory.png" alt="Settings, Integrations, Browse: the directory of apps under Google Workspace, Microsoft 365 and More apps, with a search box and a category list"><br>The <b>app directory</b>: Google Workspace, Microsoft 365 and more</td>
<td width="50%"><img src="docs/images/integration-onedrive.png" alt="@onedrive opened level by level: OneDrive, My files, Gripper v3, with its CAD and Firmware folders and its Word, PowerPoint and Excel files"><br><b>Drill down</b> into any app: OneDrive → My files → a folder</td>
</tr>
</table>

### Clip from the web

The **web clipper** for Chrome and Firefox saves an article, or just the text you selected, into
the database you choose. You get a new row with the page's address, its text without the menus
and comments, and a status, tags, a date or a person if you set them. It signs in to your server
once, reads a page only when you click it, and sends what you save to your server only.
[How to install it](docs/clipper.md).

<img src="docs/images/clipper-popup.png" width="340" alt="The clipper's popup: Reading list chosen, the title, Selection, Article or Link only, a To read checkbox, and Save to Workspace">

### Made for your computer

- **In the tray:** today's events and reminders, a summary of the day, and it can start at login.
- **Quick capture:** `Ctrl+Alt+N` (`⌥⌘N` on a Mac) from any app adds a page or a database row.
- **App lock:** Windows Hello, Touch ID, your Ubuntu password or a PIN.
- **On a Mac:** the menu bar, ⌘ shortcuts, the Dock menu, and your sign-in kept in the
  Keychain.
- **Linked files:** CAD models, datasets and recordings linked from a folder, not copied, with
  previews for images, PDFs, Word and Excel.
- **Quick find** (`Ctrl+K`) across every title and paragraph, tags, page history, backlinks,
  light and dark themes, and Notion's keyboard shortcuts.

<table>
<tr>
<td width="50%"><img src="docs/images/quick-find.png" alt="Quick find with filters for when a page was edited and how results are sorted"><br><b>Quick find</b> with filters</td>
<td width="50%"><img src="docs/images/dark.png" alt="The same page in the dark theme"><br><b>Dark theme</b></td>
</tr>
</table>

Every feature, block by block, is in [the feature list](docs/features.md).

## Coming from Notion

**Import** → **Notion** in the sidebar moves your whole Notion workspace across: paste an
integration's secret and it brings pages, databases with their formulas, relations and rollups,
every view (dashboards and linked views too), templates, synced blocks, comments, custom emoji
and people. Notion's gallery templates come across ready to fill in. A report says exactly what
couldn't come across, such as what a button did, page by page with a link to each in Notion; it's
kept as a page under the import, and downloads as Markdown.

Word and Google Docs files, Evernote, Trello, Asana, Jira, monday.com and Confluence exports,
Markdown, HTML and CSV come in too. Integrations written for Notion's API can point at your
server instead: Notion's own SDK works against it unchanged.

<table>
<tr>
<td width="50%"><img src="docs/images/notion-dashboard.png" alt="A Notion dashboard moved across: its button note, links, and a gallery of ongoing courses with a cover"><br>A <b>Notion dashboard</b>, moved across</td>
<td width="50%"><img src="docs/images/notion-report.png" alt="The Notion import report: pages, databases, rows, files, views, templates, comments and custom emoji, and what didn't come across exactly, by kind"><br>The <b>import report</b></td>
</tr>
<tr>
<td width="50%"><img src="docs/images/notion-import-report.png" alt="The Notion import report page under the import: what didn't come across, by kind, each with a link to its page here and in Notion"><br>Kept as a <b>page</b>, linked to each page here and in Notion</td>
<td width="50%"></td>
</tr>
</table>

How: [From Notion, connected](docs/desktop.md#from-notion-connected).

## Your data stays yours

- **On your computer.** Your workspace is one file on your disk, saved as you type. It works
  offline, without an account.
- **On your server, if you choose.** Sync goes only to the server you set up; nothing is sent to
  us. No analytics, no tracking, no advertising ([privacy policy](PRIVACY.md)).
- **No AI unless you connect one,** and then only with the access you give it.
- **Take it anywhere.** Export to Markdown, CSV, HTML or PDF, or back up the whole workspace to
  one `.zip`, any time.
- **Free software** under the AGPL: free to use, change and host yourself.

## Download

Get the newest version from [Releases](https://github.com/Ariehant/Workspace/releases).
The newest is a release candidate, `1.0.0-rc.2`.

| You have           | Download                                                                                                       | Then                                                                                                                                              |
| ------------------ | -------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| Windows 10 or 11   | `Workspace-Setup-<version>.exe`                                                                                | Run it. It installs for your user, no administrator rights needed                                                                                 |
| A Mac, macOS 12+   | `Workspace-<version>-universal.dmg`                                                                            | Open it and drag Workspace to Applications. One download for Intel and Apple Silicon ([first open](docs/desktop.md#on-a-mac))                     |
| Ubuntu 24.04+      | `workspace-app_<version>_amd64.deb`                                                                            | In a terminal: `cd ~/Downloads`, then `sudo apt install ./workspace-app_*_amd64.deb` ([step by step](docs/desktop.md#install-the-downloaded-deb)) |
| Ubuntu, other ways | AppImage, Snap or Flatpak                                                                                      | See [Install](docs/desktop.md#install) in the desktop guide                                                                                       |
| The calendar too   | `Workspace-Calendar-Setup-<version>.exe`, `workspace-calendar` or `Workspace-Calendar-<version>-universal.dmg` | Same as above ([calendar guide](docs/calendar-app/README.md#install))                                                                             |
| An Android phone   | `Workspace-<version>.apk`                                                                                      | Open it on the phone, then connect to your server ([phone guide](docs/mobile.md#the-android-app))                                                 |
| An iPhone or iPad  | Nothing yet (no App Store version)                                                                             | Build it with Xcode on a Mac and run it on your phone ([iOS app](docs/mobile.md#the-ios-app))                                                     |
| A server           | Nothing more                                                                                                   | In the app: **Sync** → **Set up a server on this computer**, or one command on a Linux server (below)                                             |

- **Windows:** the installers aren't signed yet, so SmartScreen may say "Windows protected your
  PC": choose **More info**, then **Run anyway**.
- **Mac:** the apps aren't signed by Apple yet, so the first time you open one, right-click
  it in Applications and choose **Open**, then **Open** again (or System Settings → Privacy &
  Security → **Open Anyway**). After that it opens normally.
- **Ubuntu:** prefer the `.deb`: it sets up what Chromium's sandbox needs on Ubuntu 24.04.
- **Updates:** the Windows apps, the `.deb`s and the AppImages update themselves (**Restart to
  update**; the `.deb` asks for your password to install); your data stays. On a Mac, the app
  says when a new version is out: **Download** gets the new `.dmg`, and you drag it to
  Applications again. On Android, open the newer `.apk` ([until there's a release key](docs/mobile.md#the-android-app),
  uninstall the old app first). Check a download with `SHA256SUMS` and its signature.
- **Uninstall:** one command removes the apps, a server on this computer and all their data
  ([uninstaller](docs/uninstall.md)).
- **Between releases,** the [latest build](https://github.com/Ariehant/Workspace/releases/tag/latest-build)
  of `main` is there too, unsigned and without updates.

### Your own server

- **On this computer:** open **Sync** in the sidebar and choose **Set up a server on this
  computer**. You create the admin account and your workspace goes up.
  - **Windows and Mac: one click, nothing to install.** The server runs inside Workspace: it
    downloads its database once (PostgreSQL, about 40 MB on Windows and 120 MB on a Mac), and
    needs no Docker, no administrator password and no WSL.
  - **Linux:** Workspace gets Docker ready (asking for your password to install it), downloads
    the server and starts it.
- **On a server with a domain** (its DNS pointing at it), one command:

  ```sh
  curl -fsSL https://raw.githubusercontent.com/Ariehant/Workspace/main/infra/install.sh \
    | sudo bash -s -- --domain notes.example.com
  ```

  `https://notes.example.com` then serves the web app, with a certificate. On a desktop, open
  **Sync** and enter the same address.

The first account becomes the admin. Single sign-on, email, S3 storage and backups are in the
[self-hosting guide](docs/self-hosting.md).

## Get started

The [getting started guide](docs/getting-started.md) is a short tour. In brief:

1. **Write.** **New page** (`Ctrl+N`; on a Mac, `⌘` wherever this says `Ctrl`), then type. `/` opens every block and command.
2. **Organise.** Nest pages in the sidebar, star favorites, and start a database with
   `/database` or from a template in the **Templates** gallery.
3. **Bring your work.** **Import** asks where it's from: Notion (your whole workspace, through
   its API, or its export), other apps' exports, or any Markdown, HTML and CSV files.
4. **Find anything** with `Ctrl+K`.
5. **Work together.** Connect to your server, invite people from **Members…**, and share pages.
6. **Keep it yours.** Export or back up from the `•••` menu and Settings, any time.

## Help

| Guide                                                | For                                                        |
| ---------------------------------------------------- | ---------------------------------------------------------- |
| [Getting started](docs/getting-started.md)           | A tour of the basics                                       |
| [Desktop guide](docs/desktop.md)                     | Installing, importing, the tray, backups and where data is |
| [Workspace Calendar](docs/calendar-app/README.md)    | Connecting calendars, views, notifications                 |
| [On a phone](docs/mobile.md)                         | The Android and iOS apps, and the phone browser            |
| [Web clipper](docs/clipper.md)                       | Saving web pages into a database from Chrome or Firefox    |
| [Self-hosting](docs/self-hosting.md)                 | Running your own server                                    |
| [AI agents](docs/agents.md)                          | Connecting ChatGPT, Claude and other AI apps               |
| [Integrations](docs/integrations.md)                 | Google Workspace, Microsoft 365, GitHub, Slack and more    |
| [API](docs/api.md)                                   | The Notion-compatible API, for your own scripts            |
| [Permissions](docs/permissions.md)                   | Who sees which rows and fields of a database               |
| [Encrypted teamspaces](docs/encryption.md)           | Pages your server stores but can't read                    |
| [Security](docs/security.md) · [Privacy](PRIVACY.md) | How your data is protected                                 |
| [Uninstall](docs/uninstall.md)                       | Removing the apps, a server and their data                 |
| [All docs](docs/README.md)                           | Everything else                                            |

Found a bug or have an idea? [Open an issue](https://github.com/Ariehant/Workspace/issues).

## For developers

Workspace is a TypeScript monorepo: Electron and React on the desktop, Yjs documents for every
page, SQLite on your computer and Postgres on the server.

```sh
corepack enable && pnpm install
pnpm dev               # the desktop app with hot reload
```

[Developing Workspace](docs/development.md) has the build and test commands, the architecture
and the map of the packages; [CONTRIBUTING.md](CONTRIBUTING.md) has what a change needs before
it's merged.

## License

Workspace is free software under the [GNU Affero General Public License 3.0](LICENSE) or later:
free to use, change and self-host. If you change it and run it for others (a server people use
over the network), offer them your changed source: set `SOURCE_URL` on the server to where it
is, and the apps' **About** links there.
