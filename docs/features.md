# Features

Everything Workspace does today, area by area. The parity target with Notion (and what's out of
scope) is in [PLAN.md](PLAN.md#3-feature-inventory-parity-target-ai-excluded); what's next for
the phone apps is in [the phone guide](mobile.md#whats-next).

**Contents:** [Pages and the editor](#pages-and-the-editor) ·
[Databases](#databases) · [Workspace and navigation](#workspace-and-navigation) ·
[Import and export](#import-and-export) · [Sync and the web app](#sync-and-the-web-app) ·
[Collaboration](#collaboration) · [Automations and forms](#automations-and-forms) ·
[API and integrations](#api-and-integrations) · [Packaging](#packaging)

## Pages and the editor

<p>
  <img src="images/editor.png" alt="A page with headings, to-dos, a diagram and a table" width="49%">
  <img src="images/slash-menu.png" alt="The slash menu open on a page, listing blocks to add" width="49%">
</p>

- **The slash menu** (`/`): text, headings, to-do, bulleted, numbered and toggle lists, toggle
  headings, quote, divider, callout, table, code, Mermaid diagrams, block and inline equations,
  table of contents, breadcrumb, columns, link to page, new sub-page, buttons, synced blocks and
  databases. Searching it also finds commands for the block you're in: a colour (`/red`,
  `/blue background`), `/turn into h2`, `/duplicate`, `/delete`, `/comment`, `/today`,
  `/reminder`, `/mention` and `/emoji`. On a database row's page, `/relation`, `/select`,
  `/formula` and the other property types add that property to the database (a relation, rollup
  or formula opens its setup; anything else opens for a value).
- **Keyboard shortcuts** as in Notion: move blocks (`Ctrl+Shift+↑/↓`), duplicate (`Ctrl+D`),
  turn into (`Ctrl+Alt+0`–`9`), the last colour again (`Ctrl+Shift+H`), check a to-do or open a
  toggle (`Ctrl+Enter`), go to the parent page (`Ctrl+Shift+U`), back and forward
  (`Ctrl+[`/`]`), dark mode (`Ctrl+Shift+L`). `Ctrl+?` (or **Keyboard shortcuts** in the
  workspace menu) lists them all; so does the [desktop guide](desktop.md#keyboard-shortcuts).
- **Markdown shortcuts:** `#`, `-`, `1.`, `[]`, `>` (toggle), `"` (quote), ` ``` `, `---`, `$$`
  and `$$x$$` (inline equation). Pasting Markdown gives blocks; copying gives Markdown.
- **Blocks:** hover a block for `+` (add below) and `⋮⋮` (drag to move; click for turn into,
  duplicate, copy link, color and delete). Drop a block on another block's edge to make columns.
- **Code:** syntax highlighting for about 190 languages, line numbers, captions, wrapping, and
  Tab/Shift+Tab on selected lines.
- **Diagrams and math:** Mermaid diagrams (code, preview or split) and KaTeX equations, with
  workspace macros and live errors.
- **Linked files** (desktop): `/linked file` points at files on the computer instead of
  copying them in: CAD files, recordings, datasets. A card shows the name, where it is, its
  size and date; it opens in its default app (a program or script never: it's shown in its
  folder), shows in the file manager, and an image shows in the page. Only files chosen on
  this computer (picked here, or in a folder linked here) are read; a path in a shared page
  says "Not linked on this computer" and offers Choose this file…. Settings → Linked folders names
  folders ("Projects"), so files in them open on every computer that links a folder under that
  name (one kept in sync with Dropbox, Syncthing or git). A moved file says so and can be
  located again; on the web, a link says it's on a computer.
- **Files & media pointers:** a database's files property can hold a file on the computer as
  well as uploads and web links (Link a file on this computer). Each opens where it is.
- **File previews:** Show preview on an attached or linked Word document (`.docx`) or Excel
  workbook (`.xlsx`) reads it in the page (sheets one at a time); linked PDFs and images show
  too.
- **Google Drive** through the server's [integration](integrations.md): chips for its links, `/` From
  your apps and Quick find. Drive cards from earlier versions stay, showing what they
  knew and opening in Drive.
- **Media:** images (upload, paste or drop; resize; crop and rotate, the file kept as it is;
  captions), video, audio, PDFs viewed in the page, any file (opens in its default app), web
  bookmarks with previews, and embeds: any https website (in a sandboxed frame, with its site
  named above it and a link to open it, since some sites refuse frames), with links from
  YouTube, Vimeo, Loom, Figma, CodePen, Google Maps, Google Docs, Sheets, Slides, Forms and
  Drive, GitHub Gists, Miro, X, Spotify, SoundCloud, Typeform, Airtable and Excalidraw turned
  into their players. Pasting a link offers Mention, Bookmark or Embed. Each frame gets only
  what its kind needs: players fullscreen, tools and documents forms and copying too, and any
  other site scripts and links only (no forms, none of your cookies for it, no referrer). No
  embed can use the camera, microphone or location, or move the app's page.
- **Tabs** (`/tabs`): content in tabs, one shown at a time. Click the open tab to rename it; `+`
  adds one and `×` deletes the open one; arrow keys move between them. Which tab is open is
  your own (it isn't saved in the page), and moving the cursor into a hidden tab opens it.
  Exports write the tabs one after another, each under its title.
- **Inline formatting:** a toolbar on selected text for bold, italic, underline, strikethrough,
  code, links, colors, equations and turn into. Ctrl+click opens a link.
- **Mentions:** `@` for pages (live titles), people, and dates ("next fri", "in 2 weeks");
  `@remind tomorrow` sets a reminder for 9:00. `:` suggests emoji, the workspace's own first
  (Settings → Emoji: an image under a name, also offered as a page icon). A pasted link can become a
  link mention: the site's icon and the page's title, as a link.
- **Find and replace** in a page (`Ctrl+F`).
- **Synced blocks:** the same content in several places, edited anywhere.
- **Buttons:** insert blocks, add or edit database pages, send a webhook or a notification;
  `@today` and `@me` in buttons and templates.
- **Page settings:** emoji or image icons; covers (gradients, colors or images,
  repositionable, and photos from Unsplash on a server with an Unsplash key, credited on the
  cover); font (default, serif, mono), small text, full width, lock, word count.
- **Verified pages** (`···` → Verify): for a week, 30 or 90 days, or indefinitely. A badge
  under the title says who verified the page and until when, or that the verification has
  expired. Copies of a page aren't verified.
- **Every block has a stable id**, for block links, comments, sync and the API.

- **Simple tables:** add and remove rows and columns, header row and column, and colour a
  row or a column (text or background) from the table's toolbar.
- **Present** (`···` → Present): the page as slides, full screen, a new slide at each divider
  (the first with the title). Arrow keys, Space and Page Up/Down move, Home and End go to the
  ends, Escape ends.

## Databases

<p>
  <img src="images/board.png" alt="A board view grouped by status" width="49%">
  <img src="images/timeline.png" alt="A timeline of projects above a table of tasks" width="49%">
</p>

Inline or full page (`/database inline`, `/database full page`, or "Get started with:
Database" on an empty page).

- **Property types:** text (with bold, italic, underline, strikethrough, code, colours and
  links: Ctrl+B, I, U, E and K while editing, or its toolbar), number (with formats), select,
  multi-select, status, date (ranges, times, reminders), checkbox, URL, email, phone, files,
  person, formula, relation, rollup, button, created and edited time and by, and unique ID.
- **Show as:** a number (or a number formula or rollup) as a progress bar or a ring, with its
  colour, the value that fills it ("Divide by", 100 by default) and the number beside it or
  not; a status as a checkbox, ticked when it's in the Complete group (ticking sets the first
  Complete option, unticking the first To-do one).
- **Views:** table, board, list, gallery, feed, calendar, timeline, chart (bar, line, pie,
  donut), form and dashboard (numbers, charts and other views in one grid). Each view has its own filters (simple chips or nested AND/OR), sorts, grouping and
  sub-grouping, column calculations, visible properties, card preview and size, and a search.
- **Dashboards over several databases:** a widget can show another database (Add a widget →
  Another database, or a widget's ••• → Database), so tasks and issues sit on one dashboard.
  A **filter for every widget** sits above them: Assigned to me, Not done, Due soon, Title
  contains, each matched in every widget's database by property name ("Assignee", "Done").
  A widget whose database has no such property says "Filter not applied: no ‘Due’ here"
  instead of quietly showing everything. Someone who can't change the dashboard can still
  filter it for themselves. Only the databases a dashboard shows are opened.
- **Table:** edit cells in place, keyboard navigation, copy and paste, undo; rename, retype,
  hide, resize, reorder, duplicate and delete columns; drag rows to reorder. "Freeze up to this
  column" keeps the first columns in place when the table scrolls sideways. Large tables only
  render the rows in view.
- **Feed:** rows as a stream of whole pages: each with its title, the properties picked for
  the view and its content, read-only. A feed loads 10 rows at first.
- **Load limit:** a table, list, gallery or feed can show 10, 25, 50, 100 or 500 pages (per
  group when grouped), then "Load more".

<p>
  <img src="images/bulk-edit.png" alt="Several database rows selected and edited at once" width="49%">
  <img src="images/row-layout.png" alt="A database row opened as a page, its properties above the text" width="49%">
</p>

- **Bulk edit:** tick rows in a table (Shift+click for a range, Ctrl+A for all, Escape to let
  go), then set a property for all of them at once (one undo step), duplicate them, copy their
  links or delete them.
- **Formulas:** Notion's Formula 2.0 language, with an editor that highlights, autocompletes,
  documents functions, previews live and points at errors. Results sort, filter and group by
  type. A formula can read related pages' properties, their formulas too
  (`prop("Tasks").map(current.prop("Done"))`).
- **Relations and rollups:** one-way or two-way, across databases or within one, with a page
  picker; rollups with Notion's calculations; sub-items nested in the table; dependencies on
  the timeline.
- **Board:** drag cards between columns, swimlanes, hidden and colored columns.
- **Calendar and timeline:** month and week calendars, drag to reschedule and resize; timeline
  zoom levels, draggable bars and dependency arrows.
- **Templates:** a default template per database or view, linked views of a database in any
  page, simple tables turned into databases and back, locked views and properties. A template
  can **repeat**: a new page from it every day, on chosen weekdays or every month, at a time
  (it's a scheduled automation, run by the server while the workspace syncs, or by the
  desktop).
- **Rows are pages:** open them in a side peek, a center peek or full page, with their
  properties above the content. Rows show up in quick find, can be linked to, and go to the
  trash when deleted.
- **Customize layout** (on a row page, for every page of the database): up to four properties
  pinned under the title; the others in the page, folded behind "Properties", or in a side
  panel; relations shown as sections of the page, listing the linked pages with a few of
  their properties, to open, add or remove.

## Workspace and navigation

<p>
  <img src="images/quick-find.png" alt="Quick find searching pages by title and text" width="49%">
  <img src="images/tabs.png" alt="Several pages open in tabs" width="49%">
</p>

- **The first start** (desktop): a short animated welcome asks for the look, whether to sync with
  a server, and whether to import, then opens a Getting started page; Skip or `Esc` leaves it.

- **Home** (sidebar → Home): the pages you visited last, the reminders coming up (`@remind` in
  pages and on dates; in the desktop app) and the pages edited last.
- **Meetings** (sidebar → Meetings): upcoming events for the next 14 days, from the date
  properties of every database (the same rows Workspace Calendar shows), grouped by day; Home
  shows the next three. **New meeting note** adds a row, dated at the next half hour, with an
  Agenda, Notes and Action items template, to a 📅 Meetings database (Date, Attendees, Type,
  and a calendar view), made the first time.
- **My tasks** (sidebar → My tasks): the rows assigned to you in every database (a Person
  property includes you), grouped by their first date: Overdue, Today, Next 7 days, Later and
  No date, each with its status and database. Done ones (a status in Complete, or a ticked
  checkbox named Done) show with **Show done**. It reads a small index kept as databases change,
  so no database is opened to list them. On a server, rows and fields hidden from you by row
  and field rules aren't listed or shown. A Notion import makes your own Notion user you, so
  what was assigned to you there is yours here.
- **People** (sidebar → People): everyone in the workspace, with email and role on a server
  (guests see names only) and its groups. Select someone to see the pages they made.
- **Sidebar:** a page tree with drag and drop to reorder or nest, favorites and a resizable
  width. Close it with the button at its top left or `Ctrl+\`; while it's closed, hold the
  mouse at the window's left edge to peek at it over the page, and pin it open from there. It
  slides open and closed (not with reduced motion). On a server workspace: sections for teamspaces, pages shared with you and your private
  pages.
- **Several pages at once:** Shift+click pages in the sidebar to pick them (Shift+click again
  picks the ones in between, Ctrl+click adds or removes one; with nothing picked, Ctrl+click
  still opens a page in a new tab); a bar at the bottom moves them (under one page or the top level), tags,
  duplicates or trashes them together. A page inside another picked one goes with it. `Esc`
  or a plain click lets go.
- **Tags** on pages, the workspace's own (Research, Robotics…), each with a color. Put them on
  from a page's ••• menu in the sidebar (**Tags**), several at once, or make one there. The
  filter above the pages shows **All pages**, only **Private** or **Shared** (on a server), or
  the pages with one tag, from every section and at any depth; it's remembered on each
  computer. **Edit tags…** in the filter renames, recolors and deletes them. Everyone in the
  workspace has the same tags (they sync, offline too); anyone who can edit a page can tag it,
  and members (not guests) can make tags.
- **Quick find** (`Ctrl+K` / `Ctrl+P`) over titles and content, with recent pages;
  `Ctrl+Enter` opens the result in a new window. Filters narrow it: titles only, a section
  (a teamspace, Shared or Private), when it was edited (today, past 7 or 30 days, past year)
  and, on a server, who created it. It sorts by best match, last edited or created; with a
  filter and nothing typed, it lists what the filter lets through. Pages made before Phase 8
  N4 don't record who created them (database rows always did).
- **Search in this page** (a page's ••• menu, or `Ctrl+Shift+F`): Quick find limited to the page
  and everything inside it, at any depth, rows of databases in it included, shown as
  "In: <page> and sub-pages" (× searches everywhere again). `Ctrl+F` still finds in the page.
- **Tabs and windows:** `Ctrl+T`, `Ctrl+W`, `Ctrl+Tab`; Ctrl+click or middle-click opens in a new
  tab; drag tabs to reorder them or out of the window. Several windows stay in sync live
  (`Ctrl+Shift+N`). Tabs and their history come back after a restart.
- **Back and forward** with `Alt+←`/`Alt+→` or the mouse's side buttons.
- **In the tray** (desktop): the app keeps running with its windows closed, so reminders, sync
  and automations go on. The tray lists today's events and reminders, and opens them. It can
  start at login, without a window, and show a summary of the day at a time you choose.
- **Quick capture** (desktop): `Ctrl+Alt+N` (`⌥⌘N` on a Mac) from any app, the tray or `workspace-app --capture`
  opens a small window that adds a page, or a row to a database you pick.
- **App lock** (desktop): Workspace locks at start, when the computer locks or sleeps, or after
  minutes away, and unlocks with Windows Hello, Touch ID, your Ubuntu password or a PIN for
  Workspace.
  While locked, nothing of the workspace is on screen, in the tray or in notifications.
- **`workspace://page/…` links** open pages and blocks, including from other apps.
- **Backlinks** under every page title, and **page history** with preview and restore.
- **Trash:** restore or delete permanently, one page or several picked with their checkboxes;
  pages are deleted after 30 days.
- **Templates gallery:** built-in templates for personal use, projects, engineering and a
  robotics lab, with previews. "Save as template" adds your own.
- **Settings** (`Ctrl+,`, or the workspace menu): one window with a section each for your
  account, appearance, language and region, notifications, emoji, members, teamspaces, sync,
  keyboard shortcuts and about (and, in the desktop app, this computer: the tray, start at
  login, the summary of the day, quick capture and the lock). The menu items for each open it at their section.
- **Themes:** light, dark and system.
- **Zoom** from 50% to 300% (`Ctrl+=`, `Ctrl+-`, `Ctrl+0` or `Ctrl` + wheel) in the desktop app,
  for every window, remembered.
- **Language and region:** dates, times, numbers and the first day of the week follow your
  region, or each your own way. The app's text is in English.
- **Accessibility:** keyboard use throughout (the page tree and tables included), names and
  roles for screen readers, WCAG AA contrast in both themes, and reduced motion. Checked with
  axe on every screen.
- Everything is saved as you type and survives restarts, including the last open page and
  which sidebar items are expanded.

## Import and export

<p>
  <img src="images/word-import.png" alt="A Word document imported as a page" width="49%">
  <img src="images/notion-import-report.png" alt="The report after a Notion import: what came across and what to check" width="49%">
</p>

- **One Import** (sidebar → Import): pick where your work is from (Notion, Word and Google
  Docs, Evernote, Trello, Asana, Jira, monday.com, Confluence, or any Markdown, HTML, CSV and
  text files); it says how to export there, and the file picker shows those files first.
- **Import from Notion, connected** (Import → Notion → Connect to Notion): the whole workspace an
  integration can see, through Notion's API: the page tree with icons, covers, columns and
  files; databases with their property types, colours, status groups, formulas, relations and
  rollups; rows with their values and content; each database's views (filters, sorts,
  grouping, gallery covers, charts and dashboards), also on linked views; templates with
  Notion's default; synced blocks; comments; custom emoji; and people. Notion's gallery
  templates (Projects & Tasks, habit trackers, finance, meeting notes…) come across whole and
  work once filled in. Buttons, which Notion doesn't describe, are marked to be made again;
  map and form views become tables. A dashboard showing views of other databases keeps them.
  People and related pages past Notion's 25 per value are fetched too. See the
  [desktop guide](desktop.md#from-notion-connected).
- **The import report** says exactly what didn't come across, by kind (not shared, links to
  pages that weren't imported, content that changed, properties, values left out, files,
  views, templates and buttons, archived items skipped), each with the page it was on, here
  and in Notion. It's kept as a **Notion import report** page under the import, can be
  **downloaded as Markdown**, and Import → **Last import's report** opens it again.
- **Import a Notion export** (Import → Notion → From an export): the zip (Markdown & CSV, or HTML), and Markdown,
  HTML, CSV and text files. Pages, databases with inferred types and relations, links and
  attachments come across.
- **Import from Evernote, Trello, Asana, Jira, monday.com and Confluence:** an Evernote notebook (`.enex`)
  as a database of notes with tags, dates, checklists and attachments; a Trello board (its
  JSON export) as a database with a board view by list, cards with labels, due dates,
  checklists and comments; an Asana project or Jira issues (their CSV export) as a database
  with a board by section or status, sub-tasks as sub-items, and notes, descriptions and
  comments in the pages; a monday.com board (its Excel export) as a database by status, with
  groups, a timeline as a date range and subitems as sub-items; and a Confluence space (its HTML export zip) as the page tree, with panels, code, tasks,
  attachments and links between pages. See the
  [desktop guide](desktop.md#import-from-other-apps) for how to export from each.
- **Import Word and Google Docs** (`.docx`; Google Docs: File → Download → Microsoft Word):
  headings (by style, in any language), bullet, numbered and nested lists, checklists, bold,
  italic, underline, strikethrough, code, colours, links, quotes, code blocks, tables (with
  header rows and merged cells), pictures with their captions, and footnotes. One document
  becomes the page itself, titled from its Title. Equations, comments and text boxes come
  across as text, or are listed in the report.
- **Export** a page (`···` → Export…) or the whole workspace as Markdown & CSV in Notion's
  layout, HTML, or PDF. A PDF of a page with its sub-pages, or of the whole workspace, is one
  document that starts with its contents, linked to each page.
- **Backups:** the whole workspace to a `.zip`, and restore from one.

## Sync and the web app

<p>
  <img src="images/sync-status.png" alt="Settings → Sync once connected: server, account, workspace and changes waiting" width="49%">
  <img src="images/web-sign-up.png" alt="Creating an account in the web app" width="49%">
</p>

These need the [self-hosted server](self-hosting.md).

- **A server in one click:** Settings → Sync → **Set up a server on this computer** gets Docker
  ready, downloads the prebuilt server, starts it, then makes your admin account and uploads the
  workspace. On a machine with a domain, `infra/install.sh --domain` does the same in one
  command, with HTTPS.
- **Server power:** the server on this computer has a status (Running, Starting, Stopped, Not
  answering), **Start**, **Stop** and **Restart**, and starts and stops by itself if you like:
  with the computer, when the app opens or quits, or on a schedule. **Pause sync** is separate:
  it stops syncing without signing out, and **Resume** carries on.
- **Several servers:** each server you sign in to is kept with its sign-in. **Switch** to another
  without typing its address or password (your pages stay on this computer), or add one. A
  server on a VPS gets **Start**, **Stop** and **Restart** from the app over SSH, its host key
  checked, with a key the app installs (the password is used once).
- **Teammates over SSH:** teammates reach a server with no domain (one at home, say) through the
  SSH gateway built into it, encrypted and with no service in between. The host turns it on in
  the server's card, and the router forwards the port by UPnP or by hand; Workspace warns when
  the connection can't be reached (carrier-grade NAT). Invites come with a code that the
  teammate's desktop app joins with: the server's host key checked, the invite used once, then
  the computer's own key.
- **Through your own VPS:** for a computer the internet can't reach, the server keeps an SSH
  connection out to a VPS of yours, set up from the server's card with the VPS's login (used
  once). Teammates go through it with the same invite codes; the VPS only relays encrypted bytes,
  and its two keys are held to one port.
- **Whose workspace is whose:** a workspace joined over SSH is listed by its name and owner
  ("Lab · Ada's workspace"), under **Team shared connections & workspaces** with every other
  server that isn't this computer's, a hosted one included (by its address until you sync).
- **Files in order:** attachments wait for changes to go first; a file you open downloads ahead
  of the rest; then oldest first, one upload and two downloads at a time. A failed one retries
  without holding up the others. Settings → Sync shows the queue with progress and retries.

- **Sync between devices:** sign in with a password or single sign-on, upload this workspace or
  use one from the server, and keep working offline. Changes stay on the computer until you sync
  (**Sync now** or Ctrl+S), through its local hub, and edits made on both sides merge. Who's
  online, Ping, cursors and notifications stay live meanwhile.
- **The web app:** the same UI in a browser, at your server's address. It keeps the pages you
  open in the browser, with edits not yet sent, so it reopens and keeps working while the server
  is away. Each account's copy is its own: someone else signing in on that browser doesn't see
  it, and signing out deletes it, in every tab at once. It exports Markdown & CSV and HTML (made
  by the server) and PDF (through the browser's print); import and backups are desktop features.
- **On a phone:** below 640 px wide the web app has a phone layout (the sidebar as a drawer,
  touch-sized menus, clear of notches). The **Android and iOS apps** are the same app connected
  to your server with a token kept in the Keystore or Keychain, with the same offline cache, the
  back button on Android, and **Share → Workspace** for text and links from other apps. See the
  [phone guide](mobile.md).
- **Server search** over everything you can read, and server-side page history and backlinks,
  so the web app has them too.

## Collaboration

<p>
  <img src="images/comments.png" alt="A comment thread on highlighted text" width="49%">
  <img src="images/presence.png" alt="Who else is on the page, with their cursor in the text" width="49%">
</p>

<p>
  <img src="images/members-invite.png" alt="Members: an invite link, and the people in the workspace with their roles" width="49%">
  <img src="images/share-dialog.png" alt="The Share dialog: people, general access and publishing to the web" width="49%">
</p>

- **Members:** invite people by email (a link to send, or an email when the server has SMTP) as
  admins, editors, commenters, viewers or guests; groups; names and pictures. Owners and admins
  change anyone's role at any time (open pages follow at once, no reload) and **Remove** ends
  their access, on every device.

  | Role      | Can                                                                            |
  | --------- | ------------------------------------------------------------------------------ |
  | Owner     | Everything, including other owners                                             |
  | Admin     | Manage members, invites, groups and settings; edit what they can reach         |
  | Editor    | Create and edit in the teamspaces they're in; private pages of their own       |
  | Commenter | Read the teamspaces they're in and comment (and suggest), never edit or create |
  | Viewer    | Read the teamspaces they're in, read-only                                      |
  | Guest     | Only the pages shared with them, with the role each page gives                 |

  A commenter or viewer never gets more than their role anywhere, even where a teamspace or a
  page gives more; and never more than a teamspace gives (a view-only teamspace stays view-only
  for an editor).

- **Encrypted teamspaces** (when the server sets `E2E_TEAMSPACES=on`): **New teamspace** has
  an **End-to-end encrypted** switch. Its pages and attachments are sealed on members' devices
  (the desktop's local hub, or the browser) and the server keeps only what it can't read; a lock
  shows by its name. Keys go from device to device: a teammate's device hands yours the key once
  you're given access ("Waiting for a teammate's device…" until then), and a new one is made
  when someone leaves. **Settings → Security** lists your devices with their safety codes, and
  revokes one. Server search, AI apps, automations, forms, publishing, row permissions and
  server history don't work there. See [Encrypted teamspaces](encryption.md).
- **Share by email:** in a page's Share dialog, type emails, people or groups (separated by
  commas, with suggestions as you type). People already in the workspace get the page at once
  (and are told); anyone else gets an email invite at once (or a link to copy, without SMTP)
  that makes them a guest with the role you chose on that page. Anyone with full access to the
  page can do it, not only owners and admins. Pending invites show in the dialog, with Revoke;
  accepting one invite gives every page shared with that address. Each computer keeps its own
  copy of the page; the server passes changes between them.
- **Who's online:** a shared page's header shows "2 online · 1 offline" for the people with
  access. After sharing, or on opening the page, this computer asks the others' computers 3
  times a minute for 5 minutes; their apps answer by themselves while running and connected
  (the page needn't be open). Then **Ping** asks again by hand, like in a video call: the
  others see "Ada is checking if you're here, on Plans", with Open. Online means an answer
  within 5 s (or the page open now); everyone else with access is offline. It doesn't ask while
  this computer is offline from the server, and says so. At most one check per 10 s.
- **Sharing:** teamspaces and per-page sharing with full access, can edit, can edit content
  (database rows only), can create pages (a database: add pages and edit only one's own), can
  comment and can view, inherited down the page tree. The server enforces it on every write.
- **Row and field permissions** (server): in a database's ••• → Permissions…, people who can
  edit it choose what everyone else sees: only the rows where a Person property (or Created
  by) includes them, and which fields are hidden. Formulas and rollups of hidden fields are
  hidden too, and people or groups can be exempted. The server enforces it: hidden rows and
  fields never reach a restricted person's devices, search, exports, notifications, webhooks,
  the REST API or AI apps ([guide](permissions.md)).
- **Share links:** Share → Share link: a link for one page, to view, comment or edit, ending
  never or in 1, 7 or 30 days. Whoever opens it signs in or creates an account (even on an
  invite-only server) and joins as a guest with that role on that page alone. A new link ends
  the old one; turning it off ends it.
- **Move to another workspace:** Move to → Another workspace (on a server, for someone with
  full access to the page): the page, its sub-pages, databases, rows and attachments are copied
  to your private pages in another of your workspaces (links and relations between them follow
  the copies), and the page goes to the trash here.
- **Request access:** a link or mention of a page you can't open shows "You don't have access
  to this page" (nothing else about it), where you ask to view, comment or edit, with a
  message. The people with full access to it get the request in their inbox and in its share
  dialog, and share it in one click (or decline); once shared, it opens where you were. A
  database row is asked for as its database. Up to 20 requests an hour.
- **Presence:** avatars in the page header, named cursors in the editor, dots in the sidebar
  and avatars on database rows others have open.
- **Comments:** on selected text or the whole page, with replies, @-mentions, reactions and
  resolve. People who may only comment suggest edits, which an editor accepts or rejects. Each
  page shows its comments on the page, minimized or hidden (`···` → Show comments).

<p>
  <img src="images/inbox.png" alt="The Inbox with a mention waiting" width="49%">
  <img src="images/mention-menu.png" alt="Typing @ on a page to mention someone" width="49%">
</p>

- **Inbox:** mentions, comments and replies on pages you follow, reminders, pages shared with
  you and requests for access (with Share and Decline), live, with desktop notifications. Email digests: after a mention, or daily, with
  one-click unsubscribe.
- **Mail in the Inbox:** Gmail and Outlook accounts, as many as you like, connected in Settings →
  Integrations. Read them together or one at a time, each thread marked with its account; reply,
  reply all, write new mail from any account, archive, mark read or unread, and search. HTML mail
  is shown without scripts, and pictures from the web only when you ask
  ([guide](integrations.md#mail-gmail-and-outlook-in-the-inbox)).
- **Publish to web:** a public, read-only page (with its sub-pages if you like), with view
  counts. **Allow duplicate as template** adds Duplicate to it: a visitor signs in (or signs
  up, where the server allows it), picks one of their workspaces, and gets a copy of what the
  page shows in their private pages there.

## Automations and forms

<p>
  <img src="images/automations.png" alt="An automation that sets a date, notifies and calls a webhook" width="49%">
  <img src="images/forms-builder.png" alt="A form made from a database: its questions, each one a property" width="49%">
</p>

- **Automations** on a database: when a page is added, a property changes, a button property
  is pressed, or on a schedule, set properties (fixed values, or a formula over the page), edit
  the pages linked in a relation (in the related database), add pages, notify people, call a
  webhook (signed with `X-Notion-Signature`) or call a plugin (below). On a server they run on the server, with the access of the person who
  made them; on a desktop that isn't synced, the app runs them (catching up on missed
  schedules).
  - **Webhooks from a desktop** go only to addresses allowed on that computer. One typed into
    an automation or a button there is allowed when it's saved. One that came with a document
    (imported, or synced from someone else) is held and shown as held until someone allows
    it: from the automation, or, for a button, in a dialog when it's pressed. Plain http, or
    an address on the computer or its network, is asked about once per origin. The address
    checked is the one connected to, and redirects aren't followed.

<img src="images/forms-public.png" alt="A shared form as someone outside the workspace fills it in" width="720">

- **Forms:** a database's form view, filled in from the app, or shared by link and filled in
  by anyone in a browser. Each response is a new row.
  - **Conditions:** a question can show only when an earlier select, status or multi-select
    answer is one of some options, or a checkbox is ticked (or not). The public page does this
    without script (CSS), and the server applies the conditions to what it's sent: a hidden
    question isn't required, and an answer to it is dropped.
  - **File questions:** up to 5 files (10 MB each, 25 MB a response on the public page),
    stored as the workspace's attachments and shown in the row's files property. A new form
    doesn't ask for files until a file question is added.

<img src="images/webhook-held.png" alt="Editing a button whose webhook to hooks.example.org came with the page: it's held until someone allows the address" width="640">

## API and integrations

<img src="images/api-token.png" alt="Settings → Integrations: an integration and its token" width="720">

- **A REST API in Notion's shape** at `/v1`: pages, blocks, databases, data sources, comments,
  search, users and file uploads, in API versions `2022-06-28` and `2025-09-03`. The official
  SDK works unchanged. Beyond Notion's: pages read and written as Markdown, and a database's
  views listed and queried as they show their rows.
- **Integrations** with tokens and capabilities, connected to pages like people are.
- **Webhooks** for page, database and comment events, verified and signed as Notion's are.

The [API guide](api.md) has the details.

## Web clipper

<img src="images/clipper-popup.png" alt="The web clipper saving an article into a database" width="720">

- **A browser extension for Chrome and Firefox** (`apps/clipper`, a few KB, no framework): save
  the **selection**, the page's **article** (its main text without menus, sidebars, comments or
  ads, the way reader modes find it) or just the **link**, into a database you can add rows to,
  as a new row with its title.
- **Properties in the popup:** select, status, tags, date, person, checkbox, text and number,
  with their options; the first URL property gets the page's address. Field rules apply.
- **Signs in once** with your server's OAuth (PKCE). Its token can only list databases and add
  rows (`/api/clip`), and works nowhere else. It reads a page only when you click it
  (`activeTab`), and sends to your server only.
- Built by CI and attached to each release as `workspace-clipper-<version>.zip`.

The [clipper guide](clipper.md) has the details. On a phone, **Share → Workspace** in the Android
and iOS apps does the same for text and links ([phone guide](mobile.md)).

## AI apps

<img src="images/ai-consent.png" alt="An AI app asks to connect to the workspace" width="720">

- **Over MCP, at `/mcp` on the server:** ChatGPT, Claude, Gemini, Grok and other MCP apps
  connect with the person's own sign-in (OAuth 2.1, password or single sign-on). Workspace asks
  which workspace and **Read only** or **Read and edit**, and the app then works as that person,
  with their access. Apps that take a fixed token use an integration's token instead.
- **Tools:** search, fetch (pages and rows as Markdown, databases with their rows), query
  databases, list people; with Read and edit, create pages and rows, update properties, add or
  replace content, and comment.
- **Settings → Integrations:** the address with a copy button, every connected app with its workspace,
  access and last use, and Disconnect. Owners can turn AI apps off for a workspace.
- **On a desktop, without a server:** Settings → **Connect AI** sets up Claude
  Desktop, Claude Code, Cursor, Gemini CLI, Codex or another MCP app, each Read only or Read and
  edit, through the local hub. Off until turned on.

No AI is built in: nothing is sent to an AI service unless you connect one. The
[AI agents guide](agents.md) has the details.

## Integrations

<img src="images/integration-directory.png" alt="Settings → Integrations: the app directory by family" width="720">

- **A directory of apps,** like ChatGPT's and Claude's connectors, grouped and searchable:
  **Google Workspace** (Drive, Gmail, Docs, Sheets, Slides, Calendar, Chat, Tasks), **Microsoft
  365** (Outlook, OneDrive, SharePoint, Teams, Outlook Calendar, To Do, OneNote, over Microsoft
  Graph) and **more apps** (GitHub, GitLab, Slack, Linear, Notion, Jira & Confluence, Asana,
  Sentry, Dropbox, Box, ClickUp, monday.com, Airtable, HubSpot, Hugging Face, another Workspace),
  each with its MCP address filled in, or any other MCP server by its address. Owners and admins turn an app on,
  choose who may use it (members, or owners and admins), and turn off tools they don't want used.
  Slack needs a client ID and secret registered with it once; anyone can bring their own OAuth
  app under Advanced.
- **Each person connects their own account:** **Sign in with GitHub / Google / Microsoft**
  (Workspace's own sign-in, back to 127.0.0.1, no developer credentials), the app's own sign-in,
  or a token under Advanced. It shows **Signed in as …** with the provider's verified email; an
  account can't be linked by two people. **Disconnect & revoke** also revokes access at the app.
  Status for each: connected, needs connecting again, can't reach it.
- **Activity:** each sign-in, disconnect and read of an app's data, yours (or, for owners and
  admins, everyone's).
- **Links of your apps become chips:** paste a link of an app you've connected (GitHub issues,
  pull requests, commits and repositories; Google Docs, Sheets, Slides, Forms and Drive files;
  Linear and Asana tasks; Notion pages; Jira issues and Confluence pages; Sentry issues; another
  Workspace's pages; anything else through the app's `fetch`) and it becomes a chip (the app's logo
  and title), read through the app, private ones too; hover for a card, click to open. Other
  links: the plain web preview.
- **`/` From your apps** (and `@`): a small search box with a pill per app, every app searched
  at once, results grouped by app (icon, title, one line); Enter inserts a chip.
- **Drill down, level by level** (like Google Chat's smart chips): `@github` → a repository →
  Branches → `main`; Drive and OneDrive folders → files; Notion pages → databases → rows; Gmail
  and Outlook accounts → labels → threads → messages; Slack channels → threads; Sheets → tabs;
  Teams → channels; every other app, a custom MCP server too, from its own list tools. → or Tab opens, ← or Backspace goes back, and Enter
  tags at any level; the chip shows the path (`AReX-Drone › main`)
  ([guide](integrations.md#drill-down-into-an-app)).
- **AI context:** Shift+Enter in that box pins the thing above the page instead; AI apps read
  it with `get_ai_context`, as the person asking, with their own connections.
- **Developer tools:** running an app's read-only tool by hand, with raw arguments, is under
  its settings, for owners and admins.
- **Quick find, "In your apps":** your connected apps are searched along with your pages.
- **Call an integration**, a step in buttons and automations: a tool, with each argument from
  text, the page's title, content (Markdown) or link, or a property of the row; its answer is
  dropped, added to the page, or put in a property. It runs on the server with the connection of
  the person who pressed the button or made the automation. Desktop-only workspaces skip it.

The [integrations guide](integrations.md) has the details.

## Packaging

- **Ubuntu 24.04 and later:** `.deb`, AppImage, Snap and Flatpak; the `.deb` includes an
  AppArmor profile for Chromium's sandbox. **Windows 10 and 11:** an installer (NSIS) for your
  user. **macOS 12 and later:** one universal `.dmg` for Intel and Apple Silicon. The calendar
  comes as a `.deb`, an AppImage, a Windows installer and a `.dmg`. See the
  [desktop guide](desktop.md).
- **Phones:** an Android `.apk` (Android 8 and later) in each release; the iOS app is built with
  Xcode ([phone guide](mobile.md)).
- **The web clipper** as a `.zip` for Chrome and Firefox ([clipper guide](clipper.md)).
- The server as a Docker image, with a Compose stack behind Caddy. See the
  [self-hosting guide](self-hosting.md).
