# Getting started

A short tour for your first hour with Workspace: pages, databases, finding things, bringing your
documents in, and working with other people. Everything here works offline in the desktop app;
the parts about other people need the [server](self-hosting.md). On a Mac, use `⌘` wherever
this says `Ctrl` (and `⌥` for `Alt`).

## Pages and blocks

<img src="images/slash-menu.png" alt="The slash menu open on a page, listing blocks to add" width="720">

- **A new page:** **New page** in the sidebar, or `Ctrl+N`. Give it a title and press `Enter`
  to start writing.
- **Blocks:** everything on a page is a block: text, headings, lists, to-dos, toggles, quotes,
  callouts, code, tables, images, files, embeds, equations, diagrams and more. Type `/` for the
  menu of all of them, or use Markdown as you type: `#` for a heading, `-` for a list, `[]` for
  a to-do, `>` for a toggle, `"` for a quote, ` ``` ` for code.
- **Quick commands:** `/` also does things: `/red` colours a block, `/today` adds a date,
  `/duplicate`, `/delete`, `/turn into heading 2`.
- **Moving blocks:** hover a block and drag its `⋮⋮` handle, or `Ctrl+Shift+↑`/`↓`. Drop it
  beside another block to make columns.
- **Linking:** `@` mentions a page, a person or a date. Paste a link and choose **Mention** to
  show it as a chip with the site's title, or **Embed** to show the site in the page.
- **Present:** `···` → **Present** shows the page as slides, full screen; each divider starts a
  new slide. Arrow keys move, Escape ends.
- **Verify:** `···` → **Verify** marks a page as checked, for a while or for good; a badge under
  the title says who did and until when.
- **Sub-pages:** `/page` adds a page inside this one. The sidebar shows the tree; drag pages
  there to reorder or nest them, and star the ones you use most.

## Databases

<p>
  <img src="images/board.png" alt="A board view grouped by status" width="49%">
  <img src="images/row-layout.png" alt="A database row opened as a page, its properties above the text" width="49%">
</p>

- **Make one:** on an empty page, **Get started with → Database**, or `/database` anywhere for
  one inside a page.
- **Properties:** text, numbers (shown as a number, a bar or a ring), selects, status, dates,
  people, files, checkboxes, links, relations, rollups, formulas (Notion's Formula 2.0) and
  more. Add one from the column header's **+**, or with `/` on a row's page (`/relation`).
- **Views:** table, board, list, gallery, feed, calendar, timeline, chart and form, each with its own
  filters, sorts and groups. **Add a view** next to the view tabs.
- **Rows are pages:** open one to write in it, as a side peek, centred, or full page. **Customize
  layout** on a row page pins the important properties under the title, folds the rest away, or
  shows related pages as a section.
- **Many rows at once:** tick rows (Shift for a range, `Ctrl+A` for all) and set a property,
  duplicate or delete them together.
- **Templates and automations:** a database's templates fill in new rows; **Repeat…** makes one
  every day, week or month. Automations set properties, add pages, notify people or call a
  webhook when something changes.

## Finding things

<p>
  <img src="images/quick-find.png" alt="Quick find searching pages by title and text" width="49%">
  <img src="images/my-tasks.png" alt="My tasks: the rows assigned to you, from every database" width="49%">
</p>

- **Home** (in the sidebar): the pages you visited last, reminders coming up and the pages
  edited last.
- **People** (in the sidebar): everyone in the workspace, and the pages each one made.
- **My tasks** (in the sidebar): the rows assigned to you in every database, by due date:
  Overdue, Today, Next 7 days, Later and No date.
- **Quick find:** `Ctrl+K`. It searches titles and content. The filters under it narrow it:
  titles only, a section, when it was edited, who created it; and it sorts by best match, last
  edited or created.
- **Search in this page:** `Ctrl+Shift+F` (or the page's `···` menu) searches only the page and
  everything inside it.
- **Several pages at once:** Shift+click pages in the sidebar, then move, tag, duplicate or trash
  them together from the bar at the bottom.
- **Back and forward:** `Alt+←` and `Alt+→`. **Tabs:** `Ctrl+T` and `Ctrl+click`. A second window:
  `Ctrl+Shift+N`.
- **Backlinks** under a page's title list the pages that link to it, and **Page history** (in the
  page's `···` menu) restores an earlier version.
- **Every shortcut:** `Ctrl+?`, or **Keyboard shortcuts** in the workspace menu.

## Bringing your documents in

<img src="images/word-import.png" alt="A Word document imported as a page" width="720">

**Import** in the sidebar asks where your work is from. For **Notion**, **Connect to Notion** moves a
workspace across through Notion's API:
pages with their layout, files and comments, and databases with their formulas, relations,
status groups, rows, views and templates. You make an integration in Notion, share your pages with it and paste its secret; the
[desktop guide](desktop.md#from-notion-connected) has the steps.

The other choices take a Notion export, Word and Google Docs files (`.docx`), Evernote
notebooks, Trello boards, Asana and Jira CSV exports, monday.com boards (Excel), Confluence
spaces, and Markdown, HTML, CSV and text files. A report
says what came over and anything that didn't. How to export from each app is in the
[desktop guide](desktop.md#import-from-other-apps).

To take things out: **Export…** in a page's `···` menu (Markdown & CSV, HTML or PDF), **Export
all workspace content…** in the workspace menu (a PDF of everything starts with its contents),
or a full backup to a `.zip`.

## With other people

<p>
  <img src="images/sync-server.png" alt="Settings → Sync: the server address, or setting up a server on this computer" width="49%">
  <img src="images/members-invite.png" alt="Members: an invite link, and the people in the workspace with their roles" width="49%">
</p>

These need a Workspace server: yours, or one someone runs for you
([self-hosting](self-hosting.md)).

1. **Connect:** click the sync line in the sidebar (**Sync is off**), or File → Sync…, and
   enter the server's address, or choose **Set up a server on this computer** to run one here.
   Sign up (the first account on a server is its admin) and choose a workspace, or make one
   from what's on this computer. Sent an invite code? Choose **Join with an invite code**.
2. **Invite:** **Members…** in the workspace menu: people by email, as members or guests, and
   groups. Teamspaces give each team its own section of the sidebar. A server on your computer
   can let teammates in from anywhere over [SSH](self-hosting.md#teammates-over-ssh), straight
   or [through a VPS of yours](self-hosting.md#through-your-own-vps).
3. **Share a page:** **Share** at the top of a page, with full access, edit, comment or view;
   or make a **Share link** for someone outside the workspace (they sign in to use it). A
   database can also be shared as **Can create pages**, for request trackers.
   Someone who opens a link to a page they can't see can **Request access**; you get it in your
   inbox and share it in one click.
4. **Work together:** see who's on a page and where their cursor is, comment on text or the whole
   page, `@`-mention people, and follow what's new in the **Inbox**.
5. **Elsewhere:** the same workspace in a browser at the server's address (with a phone layout
   on a phone), in the [Android and iOS apps](mobile.md), and pages published to the web from
   **Share → Publish**.

## With an AI app

<img src="images/ai-consent.png" alt="An AI app asks to connect to the workspace" width="720">

Workspace has no AI of its own, but the AI app you use can work in it: ChatGPT, Claude, Gemini,
Grok and others that support MCP connectors.

- **With a server:** in the AI app, add a connector with the server's address and `/mcp`
  (Settings → **AI apps** shows it). Workspace opens to sign in and asks which workspace, and
  whether the app may only read or also edit.
- **On this computer:** Settings → **Connect AI**, turn it on, pick the app, and
  paste the config it shows into the app.

Pages can hold text written by others, so choose **Read only** when that's enough. More in
[AI agents](agents.md).

## Where to learn more

- [Everything Workspace does](features.md), area by area.
- [The desktop app](desktop.md): installing, where your data lives, backups, sync.
- [Running the server](self-hosting.md): Docker Compose, sign-in, email, storage, backups.
- [The API](api.md): integrations with Notion's SDK, and webhooks.
- [AI agents](agents.md): connecting ChatGPT, Claude, Gemini and others.
- [On a phone](mobile.md): the Android and iOS apps, and the phone browser.
- [The web clipper](clipper.md): saving web pages into a database.
- [Permissions](permissions.md): who sees which rows and fields of a database.
- [Encrypted teamspaces](encryption.md): pages your server stores but can't read.
