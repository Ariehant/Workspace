# The desktop app

Workspace's desktop app works fully on its own: no account, no server, everything saved on your
computer as you type. This guide covers installing it, where it keeps your data, and connecting
it to a server.

**Contents:** [Install](#install) · [Where your data lives](#where-your-data-lives) ·
[Backups](#backups) · [Several workspaces](#several-workspaces) · [Sync](#sync) ·
[Keyboard shortcuts](#keyboard-shortcuts) · [Language and region](#language-and-region) ·
[Accessibility](#accessibility) · [Troubleshooting](#troubleshooting)

## Install

Workspace runs on Windows 10 and 11 (x64), on macOS 12 and later (Intel and Apple Silicon), and
on Ubuntu 24.04 and later (x86-64); other modern Linux desktops should work too.

### Windows

Download `Workspace-Setup-<version>.exe` from the **Assets** of the newest release on
[Releases](https://github.com/Ariehant/Workspace/releases) (or of the
[latest-build](https://github.com/Ariehant/Workspace/releases/tag/latest-build) pre-release, between
releases) and run it. It installs for your user, without administrator rights, adds Workspace to the Start
menu, and registers `workspace://` links the first time the app starts. Uninstall it from
**Settings → Apps**; that leaves your data in place.

The installer isn't signed yet, so SmartScreen may say "Windows protected your PC": choose
**More info**, then **Run anyway**.

**Updates:** the installed app updates itself, like the AppImage: it downloads a new version in
the background and offers **Restart to update** in the sidebar (turn that off, or check now, in
Workspace menu → About Workspace). Your data stays as it is. Installed from a release candidate
(`1.0.0-rc.2`), it gets the next candidates and releases; installed from a release, releases
only.

### Ubuntu and other Linux desktops

Open the repository's [Releases](https://github.com/Ariehant/Workspace/releases) page: the newest
release is at the top. Under **Assets**, download:

| File                                  | What it is                                                       |
| ------------------------------------- | ---------------------------------------------------------------- |
| `workspace-app_<version>_amd64.deb`   | The package for Ubuntu 24.04 and later. **Start with this one.** |
| `Workspace-<version>-x86_64.AppImage` | One file that runs without installing, and updates itself        |
| `SHA256SUMS`                          | Checksums of every file, to check your download                  |

A release also has a Snap and a Flatpak, and `SHA256SUMS.asc`, the checksums' signature (once the
project's key is set up). Between releases, the
[latest-build](https://github.com/Ariehant/Workspace/releases/tag/latest-build) pre-release has the
`.deb` and AppImage of `main` as it is now: CI publishes it after its tests pass and replaces it
with every change. It isn't signed and doesn't update itself.

#### Install the downloaded .deb

Your browser saves it to your **Downloads** folder.

1. Open a terminal: `Ctrl+Alt+T`, or **Show Apps** → **Terminal**.
2. Go to Downloads:

   ```sh
   cd ~/Downloads
   ```

3. (Optional) Check the download. With `SHA256SUMS` downloaded to the same folder, this should
   print `workspace-app_<version>_amd64.deb: OK`:

   ```sh
   sha256sum -c SHA256SUMS --ignore-missing
   ```

4. Install it, with the file's own name (type `./workspace-app` and press `Tab` to fill in the
   rest):

   ```sh
   sudo apt install ./workspace-app_1.0.0-rc.2_amd64.deb
   ```

   Enter your password when asked (nothing shows as you type) and answer `Y`. Keep the `./`:
   without it, apt looks for a package of that name online instead of the file. apt also installs
   anything Workspace needs that's missing.

   If it ends with
   `N: Download is performed unsandboxed as root as file '…' couldn't be accessed by user '_apt'`,
   ignore it: it only notes that the file is in your home folder. Workspace is installed.

5. Open **Show Apps**, search for **Workspace** and open it (right-click → **Pin to Dash** keeps
   it there). From a terminal, run `workspace-app`.

If apt stops with an error, see [Troubleshooting](#troubleshooting). Double-clicking the `.deb`
opens App Center instead, which may refuse or warn about a package from
outside its store; the terminal always works.

**What the `.deb` sets up:** Workspace in the applications menu, with **Quick capture** on its
right-click menu; `workspace://` links; the system password for [Lock Workspace](#lock-workspace);
and an AppArmor profile, so Chromium's sandbox works under Ubuntu 24.04's user-namespace rules.

**Updates:** the `.deb` updates itself. Workspace looks for a new version a little after it
starts and then every few hours, downloads it in the background, and offers **Restart to
update** in the sidebar. Ubuntu asks for your password to install it (the same as `sudo apt
install`), then Workspace opens again on the new version, with your data as it was. Cancel the
password and nothing changes: the update waits until you choose Restart to update again. Each
update is signed for the `.deb`, and Workspace refuses one whose signature doesn't check out.
Installed from a release candidate, it gets the next candidates and the release; from a release,
releases only. Turn that off, or check now, in Workspace menu → About Workspace. You can also
download the newer `.deb` and install it the same way as the first: apt replaces the old version.

**To uninstall,** run `sudo apt remove workspace-app`. Your workspace stays in
`~/.local/share/workspace-app/` (see [Where your data lives](#where-your-data-lives)); delete that
folder to remove it too. To remove everything at once (Workspace, Workspace Calendar, a server on
this computer and all their data), use the one-command [uninstaller](uninstall.md).

**From the apt repository** (from v1.0.0; release candidates aren't published to it): updates
come with `apt upgrade` too, as well as from Workspace itself.

```sh
curl -fsSL https://ariehant.github.io/workspace/apt/workspace-archive-keyring.gpg \
  | sudo tee /usr/share/keyrings/workspace-archive-keyring.gpg > /dev/null
echo "deb [signed-by=/usr/share/keyrings/workspace-archive-keyring.gpg] https://ariehant.github.io/workspace/apt stable main" \
  | sudo tee /etc/apt/sources.list.d/workspace.list
sudo apt update && sudo apt install workspace-app
```

**The AppImage** updates itself (from a release candidate: the next candidates too): it downloads
a new release in the background and offers
**Restart to update** in the sidebar (turn that off, or check now, in Workspace menu → About
Workspace). Ubuntu 24.04 needs FUSE 2 (`sudo apt install libfuse2t64`), and its AppArmor rules
block the Chromium sandbox for programs without a profile. To give the AppImage one, save this
as `/etc/apparmor.d/workspace-appimage` and run `sudo apparmor_parser -r` on it:

```text
abi <abi/4.0>,
include <tunables/global>

profile workspace-appimage /tmp/.mount_Worksp*/workspace-app flags=(unconfined) {
  userns,
  include if exists <local/workspace-appimage>
}
```

**The Snap** (`sudo snap install workspace-app`, once it is in the Snap Store) and **the
Flatpak** (from Flathub, once listed) update through their stores.

**From source** (Node.js 22.13 or later, pnpm 10):

```sh
git clone https://github.com/Ariehant/Workspace.git
cd Workspace
corepack enable
pnpm install
pnpm package        # apps/desktop/dist/: a .deb and an AppImage
sudo apt install ./apps/desktop/dist/workspace-app_*_amd64.deb
```

### On a Mac

Download `Workspace-<version>-universal.dmg` from the **Assets** of the newest release on
[Releases](https://github.com/Ariehant/Workspace/releases). One file works on Intel and Apple
Silicon Macs, macOS 12 Monterey or later. Open it and drag **Workspace** onto **Applications**.

**The first time you open it:** the app isn't signed by Apple yet (that needs a paid Apple
Developer account), so macOS says it "can't be opened because Apple cannot check it". Open it
once like this, and it opens normally from then on:

1. In **Applications**, right-click (or Control-click) **Workspace** and choose **Open**.
2. Choose **Open** in the dialog.

On macOS 15 and later, if there's no **Open** button: try to open it once, then go to **System
Settings → Privacy & Security**, scroll down to "Workspace was blocked" and choose **Open
Anyway**.

**What's different on a Mac:**

- Shortcuts use ⌘ where Windows and Linux use Ctrl (⌘K to find, ⌘N for a new page, ⌘, for
  Settings), and Back and Forward are ⌘[ and ⌘]. The app's menu is in the menu bar, and its
  icon (with today's pages and Quick capture) is at the top right.
- Closing the last window leaves Workspace running, as Mac apps do: click its Dock icon to
  bring a window back, or quit with ⌘Q. Right-click the Dock icon for a new window or Quick
  capture.
- The lock can unlock with **Touch ID** (see [Lock Workspace](#lock-workspace)).
- Your sign-in to a server is kept in the macOS Keychain. While the app isn't signed by
  Apple, macOS may ask once after each update whether Workspace may use it: choose **Always
  Allow**.
- **Set up a server on this computer** needs nothing else installed: the server runs inside
  Workspace (see [Sync](#sync)).

**Updates:** Workspace checks for new versions (Workspace menu → About Workspace). When one is
out, **Download** gets its `.dmg`: drag Workspace to Applications again and choose **Replace**.
Your data stays as it is. (A Mac app can only replace itself once it's signed by Apple; then it
will update itself like the Windows app.)

### The first start

The first time Workspace opens on a computer, it welcomes you: its mark draws itself in, then three
short questions follow, each one optional.

- **How should it look?** Light, dark, or following the system (Settings → Appearance later).
- **Where should your work live?** On this computer only, or on this computer and your own
  Workspace server; the second opens [Sync](#sync) when you're done.
- **Bring your notes in?** Start fresh, or open [Import](#import-from-other-apps).

**Skip**, or `Esc`, goes straight to the app. Either way it's shown once: not again after a
restart, a restore or taking a server's workspace, and not to someone who used Workspace before it
existed. A **Getting started** page waits in the sidebar, with the basics and what to try next.

## Where your data lives

| What                                 | Where                                                                  |
| ------------------------------------ | ---------------------------------------------------------------------- |
| The workspace (pages, content)       | `~/.local/share/workspace-app/workspace.db` (honours `$XDG_DATA_HOME`) |
| Attachments (images, PDFs, files)    | `~/.local/share/workspace-app/files/`                                  |
| Chromium profile (caches, GPU state) | `~/.config/Workspace/`                                                 |
| The local hub (see below)            | `~/.local/share/workspace-hub/` (`hub.db`, `files/`, `hub.log`)        |

On Windows, the workspace and its attachments are in `%APPDATA%\workspace-app\` (`workspace.db`
and `files\`), Chromium's profile is in `%APPDATA%\Workspace\`, and the local hub's data is in
`%APPDATA%\workspace-hub\`. Paste
`%APPDATA%\workspace-app` into File Explorer's address bar to open the folder.

On a Mac, they're in `~/Library/Application Support/`: `workspace-app/` (`workspace.db` and
`files/`), `Workspace/` (Chromium's profile) and `workspace-hub/`. In the Finder, choose **Go →
Go to Folder…** and paste `~/Library/Application Support/workspace-app`.

With sync on, the database also holds the changes waiting to be sent, and the sign-in,
encrypted with the system keyring. With no secure keyring, the sign-in isn't saved (see
[Sync](#sync)).

## Backups

- **From the app:** click **Workspace** at the top of the sidebar to back up the whole workspace
  to a `.zip`, or to restore one. The same menu exports it as Markdown & CSV, HTML or PDF.
- **By hand:** copy `workspace.db` and the `files/` folder while the app is closed.
- **Restoring** replaces this computer's workspace with the backup's. The current one isn't
  deleted: it's moved aside, into `before-restore-<date>` in the data folder, so a wrong restore
  can be undone by moving it back. Try a restore now and then (on a spare user account, say), so
  you know your backups work before you need them.

## Import from other apps

**Import** in the sidebar (or on the welcome screen) asks where your work is
from: Notion, Word and Google Docs, Evernote, Trello, Asana, Jira, monday.com, Confluence, or
files from anywhere (Markdown, HTML, CSV, text). Each says how to export there, and the file
picker then shows those files first. Notion offers two ways: **Connect to Notion**, through its API,
which brings everything, or **From an export**, its `.zip`.

### From Notion, connected

**Import** → **Notion** → **Connect to Notion** moves a Notion workspace across through Notion's own API,
so what an export leaves behind comes too: a database keeps its property types, select and
status colours, status groups (To-do, In progress, Complete), formulas, relations both ways and
rollups and its views, and a dashboard keeps its columns and its galleries of other databases.

1. In Notion, open [Integrations](https://www.notion.so/profile/integrations) and make a new
   internal integration. Under Capabilities give it **Read content**, **Read comments** and
   **Read user information** (without the last, people don't come across).
2. Share your pages with it: on each top page, **•••** → **Connections** → the integration.
   The pages under them come too.
3. Paste its **Internal integration secret** (`ntn_…`) in the dialog and choose **Check**: it
   says how many pages and databases the integration can see. Then **Import**.

<img src="images/notion-connect.png" alt="Import from Notion, connected: the three steps, the secret pasted, and what the integration can see: 2 pages and 2 databases" width="720">

What comes across:

- **Pages** in their tree, with icons (emoji or images), covers and content: headings, lists,
  to-dos, toggles and toggle headings, quotes, callouts, code, equations, tables, columns,
  dividers, bookmarks, embeds, links between pages and mentions of pages, dates and people.
- **Files** Notion keeps (images, PDFs, video, audio, attachments, covers) are downloaded and
  stored with the pages; files linked from elsewhere stay links.
- **Databases** with their properties, and **rows** with their values, icons, covers, content
  and who made them. A database on a page stays there, inline; a view of another database on
  a page becomes a linked view of it.
- **Formulas** whose Notion functions work here come across as formulas (Notion's references
  to other properties become `prop("Name")`), those reading related pages too
  (`prop("Tasks").filter(current.prop("Done"))`), and rollups of formulas; the others come
  across as text holding their results, and the report names them.
- **Sub-items and dependencies**: a database's "Parent item"/"Sub-item" and "Blocked
  by"/"Blocking" pairs work as they do here. Unique ids keep their prefix, and numbers keep
  Notion's currencies.
- **Views** of each database, and of each database shown on a page: tables, boards, lists,
  galleries, calendars, timelines, charts and dashboards, with their filters (relative dates
  too, and "me" in a person filter: whoever is looking), sorts, grouping, which properties
  show and how wide, and a gallery's card covers and size. A dashboard keeps the views it
  shows, from its own database or another one.
- **Templates** of each database, with their properties and content, views of other databases
  in them too; Notion's default stays the default, so **New** starts from it.
- **Synced blocks**: the original and its copies stay one block, edited in one place.
- **Comments** on pages, rows and row properties, with who wrote them and when. Someone the
  integration can't see is shown as "Someone in Notion".
- **Custom emoji** in your Notion workspace, added to this workspace's own emoji.
- **People** in the workspace, with person properties and mentions pointing at them.

A workspace made from Notion's gallery templates comes across whole, as added and still empty:
Projects & Tasks, habit trackers, reading lists, finance dashboards, meeting notes, planners.
Filled in here, their formulas, rollups and views work as they did.

<img src="images/notion-dashboard.png" alt="The Dashboard moved across: Quick Adds with a note where its button was, Navigation, and the Current Courses gallery showing only ongoing courses with their covers" width="720">

What can't come across: Notion doesn't share what a **button** does, so a button block becomes
a note saying where it was (make it again with `/button`), and a button property keeps its name
without actions. Map and form views come across as tables. A relation to a database that wasn't
shared with the integration comes across as text. A view in a template filtered to "this page"
loses that filter (set it on each new page), and a rollup Notion counts per group shows the
related values instead. Comments need the integration's **Read comments** capability; without
it the rest comes across and the report says so.

**The report.** When it's done, a report lists what didn't come across exactly, by kind: what
wasn't shared with the integration, links to pages that weren't imported, content that changed
(level 4 headings, tabs laid out one after another, a table's row headers, captions of
bookmarks and embeds, mentions that became text), properties that came across as text, values
left out (people and related pages that weren't imported, time zones of times), files that
couldn't be downloaded, views, templates and buttons, and archived pages skipped. Each line
names the page it was on, with a link to it here and to the original in Notion. The report is
kept as a **Notion import report** page under the import, **Download as Markdown** saves it,
and **Import** → **Last import's report** shows it again.

<img src="images/notion-import-report.png" alt="The Notion import report page: what didn't come across, by kind, each with links to its page here and in Notion" width="720">

The secret is used for that import only and isn't saved. Notion lets an integration make about
three requests a second, so a big workspace takes a while; an import from Notion may run for
four hours.

### From an export

**Import** → the app → **Choose files…** takes the files it exports. Everything lands under a new page
named after the file (**Import**, for several files), and a report lists what came across and what didn't.

| From        | Export there                                                       | Import            |
| ----------- | ------------------------------------------------------------------ | ----------------- |
| Notion      | Settings → Export all workspace content, Markdown & CSV or HTML    | the `.zip`        |
| Evernote    | Select notes or a notebook → Export → ENEX (one file per notebook) | the `.enex` files |
| Trello      | Board menu → Print, export and share → Export as JSON              | the `.json`       |
| Asana       | The project's menu → Export/Print → CSV                            | the `.csv`        |
| Jira        | Filters → the issues to move → Export → Export CSV (all fields)    | the `.csv`        |
| monday.com  | The board's menu → Export board to Excel                           | the `.xlsx`       |
| Confluence  | Space settings → Export space → HTML                               | the `.zip`        |
| Word        | Save as Word Document (`.docx`)                                    | the `.docx` files |
| Google Docs | File → Download → Microsoft Word (`.docx`)                         | the `.docx` files |
| Anything    | Markdown, HTML, CSV or text files                                  | the files         |

Each Evernote notebook becomes a database of its notes (tags, created and updated dates and
the source address as columns). A Trello board becomes a database shown as a board grouped by
list; its attachments come across as links (the files stay on Trello) and archived cards are
left out. An Asana project or a Jira export becomes a database shown as a board (by section, or
by status) and a table; sub-tasks become sub-items of their parent, and columns the importer
doesn't know (custom fields) come across as text. A monday.com board becomes a database by
status with its groups, its timeline as a date range and subitems as sub-items; other Excel
workbooks aren't imported yet. Jira's wiki formatting in descriptions stays
as plain text. A Confluence space becomes its page tree. Encrypted text in Evernote notes can't come
across. A single Word document becomes the page itself, titled from its Title (or its file
name); its pictures are stored with it. Older `.doc` files need saving as `.docx` first.

An import is all or nothing: if it fails or is cancelled, no pages or attachments are kept. To
keep a damaged or hostile archive from filling memory or disk, archives (and `.docx` and `.xlsx`
files, which are zips) are unpacked within limits, checked while unpacking: 2 GB in all, 500 MB
for one file, 50,000 files, zips inside zips two deep (deeper ones are imported as files), and
no file that unpacks to over 200 times its packed size once past 10 MB (a `.docx` or `.xlsx`
over them is left out, with a note in the report). File names that would leave the archive's
folder (`..`, absolute paths, drive letters) are refused; nothing is written to disk by its
name in the archive in any case. An import that runs for over 10 minutes is stopped ("This
import took too long and was stopped"). The limits are in `packages/importers/src/zip.ts`.

## Linked files

`/linked file` in a page links files on this computer without copying them into the
workspace, for files too big or too often changed to import (CAD models, rosbags, datasets).
The page keeps a pointer: the file's name, size and date, and where it is.

<img src="images/linked-files.png" alt="A page of linked files: a STEP model and a PDF from the Projects folder, an image with its preview, and a file not linked on this computer" width="720">

- **Linked folders** (Settings → Linked folders): give a folder a name, such as "Projects", and
  choose where it is on this computer. Files linked from inside it are kept as "Projects/…",
  so they open on any computer that links a "Projects" folder too: the same folder kept in
  sync by Dropbox, Syncthing or git, or a copy. Each computer chooses its own place for it.
- **Other files** are kept by their full path, and open on the computer they were linked on.
- **Only what you chose on this computer:** pages are shared, so a path in a page isn't
  permission to read a file. Workspace looks at a linked file only if you picked that file on
  this computer, or it's in a folder you linked here. Anything else says **Not linked on this
  computer**, and nothing about it is read: **Choose this file…** opens a file dialog, and the
  file you pick there can be used from then on. The list of what you chose stays on this
  computer (`linked-files.json` in the data folder): it isn't synced, and it isn't in backups.
  A file linked by its full path before this check came in needs choosing once more.
- **Where it really is:** each time a file is shown or opened, Workspace follows symlinks and
  checks that the real file is still inside what you chose. A symlink in a linked folder that
  leads out of it doesn't count, and neither does a file or folder you chose that has since
  been replaced by a symlink. On Windows, network paths (`\\server\share`) and device paths
  in a page are refused before anything is looked at.
- **Nothing runs from a page:** a file opens when you click it. A program or script (an
  executable, `.sh`, `.bat`, `.lnk`, `.app`, `.AppImage`, `.desktop`…, or a file marked
  executable) never opens from a page: Workspace offers to show it in its folder, where you can
  open it yourself. The same goes for attachments. Previews are for images, PDFs, Word
  documents and Excel workbooks, up to 50 MB. The page can't change where a linked folder is:
  only Settings can.
- **Moved or missing:** the link says so; **Locate…** points it at the new place.

## Google Drive

Google Drive is one of your server's [integrations](integrations.md): once your workspace syncs
with a server and Drive is turned on there, connect your Google account in Settings →
**Integrations**. Then a Drive link you paste becomes a chip, `/` → **From your apps**
inserts from Drive, and **Ctrl+K** searches it too. The desktop doesn't sign in to Google on its
own.

Drive files linked into pages by an earlier version stay as cards: each shows the name, kind,
size and date it had when it was linked, and opens the file in Drive. Updating to this version
forgets that older sign-in on this computer; you can also remove Workspace's access in your
[Google account](https://myaccount.google.com/permissions).

## Several workspaces

Set `WORKSPACE_DATA_DIR` to keep a workspace somewhere else, for example one per project:

```sh
WORKSPACE_DATA_DIR=~/notes/lab workspace-app
```

## The local hub

The Workspace apps on one computer (Workspace and Workspace Calendar) share a small background
process, the **local hub**:

- **One port:** it listens on `127.0.0.1` only (port 47821, or another free one), so the apps
  reach each other without a server and without the network.
- **Started on demand:** the first app that needs it starts it, and the others find it. It exits
  by itself about a minute after the last app has quit, so it uses no memory while nothing runs.
- **Your data:** it keeps a copy of each workspace in `workspace-hub/hub.db`, and its
  attachments. Workspace puts a workspace there the first time it starts with the hub, then sends
  each change as you make it, and the other apps' changes arrive live.
- **Private to you:** every request needs the token in `workspace-hub/hub.json`, a file only your
  account can read.

**Workspace Calendar** reads and writes your workspaces through the hub, without a server: its
**Connect Workspace** lists them first. The hub answers it with the same `/v1` API a server
gives integrations (people, pages, databases and search), from its copy, so an event changed in
the calendar is in Workspace at once.

AI apps on this computer (Claude Desktop and Code, Cursor, Gemini CLI, Codex, ...) can use your
workspace through the hub too, once you turn them on in Settings → **Connect AI**: see
[AI agents](agents.md#connect-ai-on-this-computer-no-server). Each app gets its own
entry there, Read only or Read and edit, and the hub checks it on every connection.

A workspace on a server goes through the hub too: the hub, not the app, syncs it with the server,
when you ask (see [Sync](#sync)). To run Workspace without the hub, start it with
`WORKSPACE_HUB=off`: it then syncs with a server directly and live, as before. The hub writes what
it does to `workspace-hub/hub.log`.

## Sync

Open **Sync** in the sidebar (or File → Sync…) and enter your server's address. Sign in with a
password or single sign-on, then upload this workspace or use one from the server.

**No server yet?** Choose **Set up a server on this computer** under the address. Workspace
starts it at `http://localhost:3000` and waits until it answers. Then you create its admin
account and upload this workspace. Once it's set up, the same button reads **Use the server on
this computer**. A server on a domain, for your other devices, is one command: see the
[self-hosting guide](self-hosting.md#start-it).

- **On Windows and on a Mac, it's built in:** one click, nothing else to install (no Docker, no
  administrator password, no WSL). The server runs inside Workspace, and its database is
  PostgreSQL 17, which Workspace downloads once from the npm registry (about 40 MB on Windows,
  120 MB on a Mac), checks against the checksum built into the app, and keeps. It runs while
  Workspace runs, and starts when Workspace opens: to keep it up for your teammates, let
  Workspace stay in the tray when its windows close (Settings → This computer), and tick
  **Start with the computer** on its card (Workspace then opens in the tray when you sign in).
  Quitting Workspace stops the server and its database cleanly.
  - Its folder is `server` in Workspace's data folder (`%APPDATA%\workspace-app\server` on
    Windows, `~/Library/Application Support/workspace-app/server` on a Mac): the settings
    (`.env`), the database (`database`), attachments (`files`), and the logs `server.log` and
    `database.log`. Back it up with Workspace closed, or use the server's own backup
    ([self-hosting guide](self-hosting.md)).
  - The database listens only on this computer (`127.0.0.1`, from port 54320), with a password
    made for it.
- **On Linux, it runs in Docker:** Workspace installs or starts Docker after asking for your
  password, downloads the server's image and starts it. It starts again with your computer,
  whether Workspace is open or not.

**The server on this computer** has its own card at the top of Sync once it's set up: its
status (Running, Starting…, Stopped, Not answering), **Start**, **Stop** and **Restart**, and
**Start and stop by itself**: with the computer, when Workspace opens, when it quits, or on a
schedule of days and hours (a built-in server always stops when Workspace quits, so that choice
isn't there). Stopping the server isn't the same as pausing sync: see the
[self-hosting guide](self-hosting.md#start-stop-and-restart-it).

**Your sign-in is protected:**

- The address must start with `https://`. Plain `http://` works only for a server on this
  computer (`localhost`, `127.0.0.1`, `[::1]`): anywhere else it would send your password
  unprotected, so Workspace refuses it. It also won't follow the server to another address
  with your sign-in.
- The sign-in is saved encrypted with the system keyring (GNOME Keyring or KWallet on Linux, the
  Keychain on macOS, Windows' own). If there's no secure keyring, it isn't saved: you sign in
  again after restarting Workspace, and Settings → Sync says so. A sign-in an older version
  saved without one is used once, then removed from disk.

**You choose when to sync**, like saving a file:

- Your changes stay on this computer, shared with its other Workspace apps through the local hub.
  The sidebar counts them ("3 changes to sync").
- **Sync now** (next to that count, in Settings → Sync, or **Ctrl+S**) sends them to the server and
  brings everyone else's, attachments included. Starting to sync a workspace syncs it once at once.
- Changes merge: nothing is overwritten, whoever synced first.
- **Live meanwhile:** who's online, Ping, other people's cursors and notifications don't wait. The
  app keeps a light connection to the server for them, which carries no pages.

**Files go in order.** Attachments (images, PDFs, anything you drop in a page) don't all crawl
along at once, and a big one never holds up your text:

1. **Changes first.** A file waits while edits, comments or other changes are still to be sent.
2. **A file you open goes next:** an attachment made on another device, opened here, goes ahead
   of everything else waiting to download.
3. **Then in the order they were added**, oldest first: one upload and two downloads at a time.
4. **A failure doesn't block the line.** That file waits (1 s, 5 s, 30 s, 2 min, then every
   5 min) while the ones behind it go, then tries again. One the server refuses as too large is
   dropped, not retried forever.

Settings → Sync shows the **File queue** while anything waits: what's moving now with its
progress, what's next, and what failed with why and when it tries again (**Try again now** goes
at once). The sidebar says "Sending gripper.png (40%)" or "Receiving …". This works the same
over SSH, through a relay, or at an https address, and in the hub, between this computer and
the server.

![The file queue while offline: a file added meanwhile waits, 1 to send](images/sync-file-queue.png)

**Pause sync** (in Settings → Sync, or the tray menu) stops talking to the server without
signing out: no syncing, Sync now or Ctrl+S, and no live connection. The sidebar says "Sync
paused" and counts the changes waiting; it stays paused after a restart. **Resume** picks up
where it left off, and the next sync sends what waited. **Stop syncing** is different: it signs
out and keeps the pages on this computer only.

### Several servers

Every server you sign in to is kept at the bottom of Settings → Sync, with its sign-in
(encrypted with the keyring, like the one in use):

- **Servers:** the server on this computer, if you set one up.
- **Team shared connections & workspaces:** every other one. A workspace you joined over SSH is
  named by the workspace, with whose it is ("Lab · Ada's workspace · Over SSH, port 2222"); one
  you made yourself on a team server says "Your workspace". A server run elsewhere (a VPS, or a
  hosted server your team uses) is listed here too, by its workspace once you sync with it, and
  by its address until then.

![A teammate's workspace joined over SSH: Lab, Ada's workspace, under Team shared connections & workspaces](images/saved-servers.png)

- **Switch** stops syncing with the server in use and goes to the other, without typing its
  address or password again. Your pages stay on this computer, as with **Stop syncing**, and
  Workspace says so before it switches. Then you pick a workspace there, upload this one, or
  merge or replace as when you first started syncing. Switching back works the same way.
- **Add another server…** does the same for a server you haven't used yet: type its address
  and sign in.
- The trash button forgets a server you aren't using: its sign-in ends there, and its SSH access
  (below) is removed.
- If a saved sign-in has ended since (you signed out everywhere, say), you sign in again.

**A server on a VPS, from here.** **Control its machine over SSH…** under a saved server gives
it the same **Start**, **Stop** and **Restart** as the server on this computer, with its status:

![A VPS server's card: its SSH login, Running, Stop and Restart](images/vps-server-card.png)

1. Type the machine's address, SSH port and user, and choose **Connect**. Workspace shows the
   machine's host key fingerprint: check it against the one the machine shows (`ssh-keygen -lf
/etc/ssh/ssh_host_ed25519_key.pub` there) before going on.
2. Give that user's password once, or a key file. With a password, Workspace makes its own key,
   adds it to that user's `~/.ssh/authorized_keys`, and doesn't keep the password.
3. The user must be able to run Docker: in the `docker` group, or allowed `sudo` without a
   password. If not, Workspace says what's missing.

Workspace finds the server that [`install.sh`](self-hosting.md#on-a-server-with-a-domain-with-one-command)
set up there, and runs only `docker compose` commands for it. A VPS stays on, so the rules for
starting and stopping by itself are only for the server on this computer. **Forget SSH access**
takes Workspace's key out of `authorized_keys` again.

### Teammates over SSH

A server with no domain, such as one on a teammate's computer, can still be reached over its
[SSH gateway](self-hosting.md#teammates-over-ssh). The person running it turns on **Teammates
over SSH** on the server's card, and **Members → Invite** then gives an invite code with each
link.

When teammates can't reach that computer (carrier-grade NAT, no port open), its owner can set
up **Through your own VPS** on the same card instead: a VPS of theirs passes the connection
along, and nothing needs to be open at home
([self-hosting](self-hosting.md#through-your-own-vps)). It takes the VPS's address and an
account's password (once) or a key file; the card then says whether the server is connected
through it, and **Stop using it** shows the command that takes its keys off the VPS.

**Joining:** **Sync → Join with an invite code**, paste the code, give your name and a password.

![Joining a workspace with an invite code](images/ssh-join.png)

1. Workspace connects to the server over SSH and checks its host key against the one in the code,
   so nobody in between can stand in for it.
2. It uses the invite once, as the SSH password, makes your account there (or signs in to the one
   you have) and accepts the invite.
3. It makes this computer's own SSH key, registers it with your account, and connects with that
   from then on. The key is kept encrypted with the keyring.
4. Then you choose the workspace, as when you first start syncing.

With a relay, the code says "Over SSH through the relay …": Workspace checks the VPS's host key
too, goes through the VPS with the code's relay key, and runs the same SSH connection to the
server inside it, so the VPS sees only encrypted bytes.

The code also says whose workspace it is, so the join shows "Join **Lab** (Ada's workspace) as
Editor". The server is at `http://127.0.0.1:<port>` on this computer, through the tunnel, and
stays under **Team shared connections & workspaces**, named by its workspace and owner, with
"Over SSH" (or "through the relay") and the tunnel's state. The tunnel reconnects by itself after sleep or
a dropped connection. If you're removed from the workspace, it stops with "didn't let this
computer in".

### Sharing and who's online

On a synced workspace, **Share** in a page's header shares it: type emails, people or groups,
separated by commas, choose a role and press **Invite**. Workspace members get the page right
away; other addresses get an email invite (or, when the server can't send email, a link to copy
and send yourself) and join as guests with access to that page. Pending invites are listed in
the dialog, with **Revoke**.

A shared page's header then shows who of the people with access is online, for example
"1 online · 2 offline". Click it for the list and **Ping**:

- After you share, or when you open the page, the app asks every 20 seconds for 5 minutes.
- The other people's apps answer by themselves while they run and are connected to the server,
  even with the page closed, and even with every window closed while Workspace stays in the
  tray.
- **Ping** asks again whenever you like (once per 10 seconds). The people asked see who's
  checking, on which page, with **Open**.
- While this computer is offline, it can't ask and says so.

## In the tray and at login

Workspace can keep running when you close its windows, start when you sign in, and tell you
what's on today. These settings are in **Settings → This computer**.

- **Keep running in the tray when its windows are closed** (on by default). Reminders, sync and
  automations go on in the background. The tray icon (the notification area on Windows, the
  top bar on Ubuntu, the menu bar on a Mac) lists today's events (database rows dated today) and reminders, soonest
  first, with the next one in its tooltip: "3 today · next: Stand-up 10:00". Click an item to
  open its page. The menu also has **Open Workspace**, **Quick Capture…**, **Sync Now** and
  **Pause Sync** (on a synced workspace), the server on this computer's status with **Start
  Server** or **Stop Server** (once it's set up), and **Quit Workspace**. File → Quit quits too. The first time you close the
  last window, a notification says the app is still running.
- **Start Workspace when you sign in to this computer** (off by default). It starts in the
  tray, without a window. On Windows and on a Mac it's a login item (on a Mac,
  System Settings → General → Login Items lists it). On Linux it's
  `~/.config/autostart/workspace-app.desktop`, which points at the AppImage when you use one.
  The Snap and the Flatpak can't add themselves: add Workspace in your system's Startup
  Applications instead.
- **A summary of the day** (at 09:00 by default, or off): one notification a day with how many
  events and reminders are on today and the first three. If the app starts later that day (up
  to six hours late), it shows then.

On Ubuntu, the tray icon needs the AppIndicator extension, which Ubuntu turns on by default. On
a GNOME without it (Fedora, for example), the icon doesn't show: start Workspace again from the
launcher to get its window back, or turn **Keep running in the tray** off.

## Quick capture

A small window over your other apps for a thought you don't want to lose. Type a title, add a
note if you like, choose **Add to** (a new page, or one of your databases, the ones used
lately first), and press `Enter` (`Ctrl+Enter` from the note). `Esc` closes it. A new page goes
to your private pages on a synced workspace. A database row gets the title and the note; fill
in its other properties later. It remembers where the last one went.

Open it with:

- the shortcut **`Ctrl+Alt+N`** (**`⌥⌘N`** on a Mac), from any app. Change it or turn it off in Settings → This
  computer, which also says when another app already has it;
- **Quick Capture…** in the tray, or in the File menu;
- the command `workspace-app --capture` (Settings shows the exact one for your install, with
  **Copy**);
- **Quick capture** on the launcher's right-click menu (the `.deb`).

**On Ubuntu's Wayland session,** GNOME doesn't let apps listen for keys in other apps, so the
shortcut may do nothing. Add it in **Settings → Keyboard → Keyboard Shortcuts → Custom
Shortcuts** instead: name it "Quick capture", use the command from Settings → This computer, and
choose your keys.

## Lock Workspace

Lock Workspace so someone at your computer can't read it while you're away. Set it up in
**Settings → This computer → Lock**:

- **Off** (the default).
- **When it starts, and when the computer locks or sleeps.**
- **Also after 5, 15 or 30 minutes away** (no keyboard or mouse use).

Turning it on asks for a PIN for Workspace, 4 to 12 digits.

**Unlocking:**

- **On Windows,** you unlock with **Windows Hello**: its PIN, a fingerprint or your face.
- **On a Mac with Touch ID,** you unlock with your fingerprint.
- **On Ubuntu with the `.deb`,** you unlock with **your account password**, in the system's own
  dialog. The `.deb` installs a polkit action that asks for your own password, not an
  administrator's, every time.
- **Workspace's PIN** works everywhere: with the AppImage, the Snap and the Flatpak, and on a
  Mac without Touch ID, where the computer's sign-in isn't available, and as a fallback when
  Windows Hello, Touch ID or the password dialog isn't there.
- After 5 wrong PINs, each further try waits 30 seconds, then twice as long each time. This
  carries over a restart.

**Lock now** in Settings, **Lock Workspace** in the tray, and File → Lock Workspace lock it at
once.

**While it's locked:**

- Every window shows only the lock screen. The page isn't hidden behind it: it isn't in the
  window at all. Window titles say "Workspace".
- The tray shows only "Workspace is locked", **Unlock…** and **Quit**.
- Notifications say "Workspace: a reminder" without the page's title. The summary of the day
  gives counts only.
- Quick capture asks you to unlock first.
- Sync, reminders and automations go on.

Changing the lock (the setting, the PIN, or turning it off) asks you to confirm it's you, with
the computer's sign-in or the PIN.

**What it doesn't do:**

- It hides the app from someone at your unlocked computer. It doesn't encrypt your workspace
  on disk: your system's disk encryption (BitLocker, LUKS) does that. Someone signed in as you
  can still read the files.
- AI apps you set up on this computer keep their access through the local hub while
  Workspace is locked.
- On Linux, Workspace can't tell when the screen locks; it locks when the computer sleeps.
  How long you've been away comes from the system; on some Wayland desktops it isn't
  available, so lock when you leave, or turn on your system's own screen lock.

## Keyboard shortcuts

**Keyboard shortcuts** in the workspace menu (or `Ctrl+?`) lists these in the app. On a Mac,
read ⌘ for `Ctrl` (`⌘K`, `⇧⌘F`; the app shows them that way), except `Ctrl+Tab`, which is
Control+Tab there too; Back and Forward are `⌘[` and `⌘]` only (⌥← and ⌥→ move by word).

| Shortcut                               | Does                                                      |
| -------------------------------------- | --------------------------------------------------------- |
| `Ctrl+K` or `Ctrl+P`                   | Quick find (`Ctrl+Enter`: in a new window)                |
| `Ctrl+N`                               | New page                                                  |
| `Ctrl+T` / `Ctrl+W`                    | New tab / close tab                                       |
| `Ctrl+Tab`                             | Next tab                                                  |
| `Ctrl+Shift+N`                         | New window                                                |
| `Ctrl+Alt+N`                           | Quick capture, from any app (see above)                   |
| `Alt+←` / `Alt+→`, `Ctrl+[` / `Ctrl+]` | Back / forward                                            |
| `Ctrl+Shift+U`                         | Go to the parent page                                     |
| `Ctrl+\`                               | Show or hide the sidebar                                  |
| `Ctrl+Shift+L`                         | Dark or light mode                                        |
| `Ctrl+=` / `Ctrl+-`                    | Zoom in / out (also `Ctrl` + mouse wheel)                 |
| `Ctrl+0`                               | Actual size (100%)                                        |
| `Ctrl+F`                               | Find and replace in the page                              |
| `Ctrl+Shift+F`                         | Search in this page and its sub-pages                     |
| `Ctrl+?`                               | List the keyboard shortcuts                               |
| `/`                                    | Insert a block, or a command (`/red`, `/turn into h2`, …) |
| `@`                                    | Mention a page, a person or a date                        |
| `:`                                    | Emoji                                                     |
| `Ctrl+B`, `Ctrl+I`, `Ctrl+U`           | Bold, italic, underline                                   |
| `Ctrl+Shift+S`                         | Strikethrough                                             |
| `Ctrl+E` / `Ctrl+Shift+E`              | Inline code / inline equation                             |
| `Ctrl+Shift+H`                         | The colour used last                                      |
| `Ctrl+Shift+M`                         | Comment on the selection                                  |
| `Tab` / `Shift+Tab`                    | Indent / outdent                                          |
| `Shift+↑` / `Shift+↓`                  | Select blocks                                             |
| `Ctrl+Shift+↑` / `Ctrl+Shift+↓`        | Move the block (or the selected blocks) up / down         |
| `Ctrl+D`                               | Duplicate the block (or the selected blocks)              |
| `Ctrl+Enter`                           | Check a to-do, or open or close a toggle                  |
| `Ctrl+Alt+0`                           | Turn into text                                            |
| `Ctrl+Alt+1` / `2` / `3`               | Turn into a heading 1 / 2 / 3                             |
| `Ctrl+Alt+4` / `5` / `6`               | Turn into a to-do / bulleted list / numbered list         |
| `Ctrl+Alt+7` / `8`                     | Turn into a toggle / code                                 |
| `Ctrl+Alt+9`                           | A new sub-page here                                       |

In the sidebar's page tree, `↑` `↓` move between pages, `→` `←` expand and collapse, and
`Enter` opens the page. In a database table, the arrow keys move between cells, `Enter` or
typing edits one, and `Tab` moves along the row (and on out of the table past its end).

The zoom applies to every window and is remembered. **Appearance** in the sidebar shows the
level, with Zoom in, Zoom out and Actual size; so does the View menu (press `Alt` to show the
menu bar).

## Appearance and animations

**Settings → Appearance** picks the theme (the system's, light or dark) and how much moves:

| Animations    | What moves                                                                    |
| ------------- | ----------------------------------------------------------------------------- |
| **Automatic** | Full on most computers; Simple on one with 4 GB of memory or less, or 4 cores |
| **Full**      | Windows and menus open with a small spring, lists rise in one after another   |
| **Simple**    | Quick fades only, for little memory                                           |
| **Off**       | Nothing moves                                                                 |

Every animation moves only what the graphics card can move by itself (position, size and
fade), runs once as something opens and leaves nothing behind, so it stays smooth on an old
computer and costs almost no memory. Closing is immediate. **Reduce motion** in the system's
settings turns animations off, whatever is chosen here.

## Language and region

**Settings → Language and region** (`Ctrl+,`, or the workspace menu) sets how dates, times and numbers look: pick your
region (it starts as your system's), or set the date format, the 12- or 24-hour clock and the
first day of the week on their own. The app's text is in English for now. A database property
with its own date or number format keeps it.

## Accessibility

- **Keyboard:** pages, databases, sharing and settings work without a mouse. Moving a page to
  another parent works from its menu (Move to), and moving a card or a date from the row's
  properties. Buttons that show on hover show when focused too, and dialogs return the focus
  to what opened them.
- **Screen readers:** controls have names and roles, and sync changes and new notifications are
  announced. Tested with axe in both themes; checked by hand with Orca before each release.
- **Contrast:** text meets WCAG AA (4.5:1) in the light and dark themes.
- **Zoom:** see [Keyboard shortcuts](#keyboard-shortcuts).
- **Motion:** the system's Reduce motion is followed; see [Appearance](#appearance-and-animations).
- **Less motion:** with the system's reduced motion setting on (GNOME: Settings → Accessibility
  → Reduce Animation), the app drops its animations (the first-start welcome included) and smooth
  scrolling.

## Troubleshooting

- **The app doesn't start from a terminal as root** (containers, CI): Chromium refuses its
  sandbox as root. Run as a normal user, or pass `--no-sandbox` for a one-off test.
- **`sudo apt install` says "dpkg was interrupted, you must manually run 'sudo dpkg --configure -a'"**:
  an earlier install or system update stopped halfway, and apt won't install anything until it's
  finished. Run `sudo dpkg --configure -a` and let it finish (if it reports errors, run
  `sudo apt --fix-broken install`), then install the `.deb` again.
- **`sudo apt install` says "Could not get lock /var/lib/dpkg/lock-frontend"**: a system update is
  running in the background. Wait for it (or close Software Updater) and try again.
- **The AppImage closes at once:** install `libfuse2t64`, or use the `.deb` (see
  [Install](#install)).
- **Main-process errors:** run `workspace-app` from a terminal to see its log.
- **Windows: "Windows protected your PC"** when installing: the installer isn't signed yet.
  Choose **More info**, then **Run anyway**.
- **Windows: no notifications** from automations or reminders: check **Settings → System →
  Notifications** for Workspace, and that Focus (Do not disturb) is off.
- **Mac: "Workspace can't be opened because Apple cannot check it"**: the app isn't signed by
  Apple yet. Right-click it in Applications and choose **Open** (see [On a Mac](#on-a-mac)).
- **Mac: it asks for your Keychain password after an update**: while the app isn't signed, macOS
  sees each version as a new app. Choose **Always Allow**.
- **Mac: no notifications**: check **System Settings → Notifications → Workspace**, and that a
  Focus isn't on.
- **Mac: main-process errors:** run `/Applications/Workspace.app/Contents/MacOS/Workspace` from
  Terminal to see its log.
