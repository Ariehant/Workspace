# The web clipper

Save an article, or the text you selected, from Chrome or Firefox straight into one of your
Workspace databases: a new row with the page's title, its address and its text, and the
properties you pick (a status, tags, a date, a person…). Not just a bookmark.

![The clipper's popup: a database, a title, Selection / Article / Link only, a property, and Save to Workspace](images/clipper-popup.png)

It needs a [Workspace server](self-hosting.md) (the desktop app on its own has no address a
browser can sign in to).

## Install

Each release has `workspace-clipper-<version>.zip`. The same file works in both browsers. CI
also builds it for every change (the `workspace-clipper` artifact), and
`pnpm --filter @workspace/clipper build` makes it in `apps/clipper/dist/`.

- **Chrome, Edge, Brave:** unzip it, open `chrome://extensions`, turn on **Developer mode**,
  then **Load unpacked** and choose the unzipped folder.
- **Firefox (115 or later):** open `about:debugging#/runtime/this-firefox`, then **Load
  Temporary Add-on…** and choose the zip, or the `manifest.json` in the unzipped folder.
  Firefox removes a temporary add-on when it quits. To keep it, sign it as an unlisted add-on
  on addons.mozilla.org.

Pin it to the toolbar to keep it one click away. **Alt+Shift+S** also opens it.

## Sign in

1. Click the clipper and type your server's address, for example `https://workspace.example.com`
   (on this computer, `http://localhost:3000` works too).
2. **Sign in.** The browser opens your server's sign-in page (password or single sign-on), then
   asks: _Let Workspace Clipper save pages to Workspace?_ Choose the workspace and **Allow**.
3. That's it: the clipper stays signed in (its access is renewed by itself) until you
   **Sign out** in it, or disconnect it in **Settings → Integrations** (under the connected
   apps).

The clipper registers itself with your server and signs in with OAuth 2.1 and PKCE, as AI apps
do. Its access is narrower:

- it can only list the databases you can add rows to, read their properties, and add rows;
- it can't read your pages, search, or change anything that already exists;
- its token works for the clipper's routes and nowhere else.

The clipper isn't an AI app, so it works even in a workspace whose owners turned AI apps off.

## Clip

Open the page, click the clipper, and choose:

- **Database:** one you can add rows to, that is, where you have **Can create pages** or more.
  It remembers the last one.
- **Title:** the page's title, which you can change.
- **What to save:**
  - **Selection** (chosen when you've selected text): just that, with its formatting.
  - **Article:** the page's main text, without its menus, sidebars, comments, share buttons
    and ads, as a reader view would show it.
  - **Link only:** the title and the address. This is the only choice on pages the browser
    doesn't let extensions read (the browser's own pages, the web store, PDFs).
- **Properties:**
  - select, status, tags, date, person, checkbox, text and number properties are offered,
    with the options they already have;
  - the first URL property gets the page's address;
  - properties hidden from you by the database's [field rules](permissions.md) aren't offered.

**Save to Workspace** adds the row, as you, and links to it (**Open in Workspace**).

What's kept from the page:

- headings, paragraphs, lists, quotes, code, tables, links and images;
- images stay at their web address (they aren't copied to your server);
- links and images get full addresses;
- scripts, styles, forms and frames are left out;
- a clip is at most 500 KB of HTML, cut at a paragraph.

## Privacy

- **Reading pages:** the clipper only reads a page when you click its button on that page
  (`activeTab`), and only to make the clip. It has no access to your other tabs or your
  history, and nothing of it runs in pages otherwise.
- **Where things go:** what you save goes to your server and nowhere else. There's no
  analytics or tracking, and no other service.
- **What it stores:** the browser keeps the server's address, the clipper's sign-in, and the
  last database you used, in the extension's own storage.

## For developers

Server routes, in `apps/server/src/clip/routes.ts`. Each takes the clipper's token only.

| Route                         | What it does                                                                              |
| ----------------------------- | ----------------------------------------------------------------------------------------- |
| `GET /api/clip/databases`     | The workspace's name, and the databases the person can add rows to (id, title, icon)      |
| `GET /api/clip/databases/:id` | That database's simple properties with their options, its people, and the person's own id |
| `POST /api/clip`              | `{ databaseId, title, url?, html? \| text?, values? }`: a new row; answers `{ id, url }`  |

How the routes work:

- **Values** are keyed by property id:
  - an option's id or name for select and status;
  - a list of them for tags;
  - `YYYY-MM-DD` for a date;
  - a list of user ids for a person.
    Only existing options are taken. Adding one would change the database's structure.
- **Making the row:** the row is made through the `/v1` API's own page route, so its checks,
  roles and row and field rules apply.
- **Browsers:** they may call these routes only from extension pages (`chrome-extension://`,
  `moz-extension://`). Other web pages get 403.
- **Rate limit:** each connection gets 20 requests at once, then one a second.
- **Tokens:** they're for `resource=<server>/api/clip`. `/mcp` refuses them, and these routes
  refuse an AI app's token.

The extension, in `apps/clipper`:

- vanilla TypeScript, with no framework and no background page;
- the popup is about 12 KB, the zip about 11 KB;
- `src/clip-page.ts`: what's taken from a page;
- `src/auth.ts`: signing in;
- `src/popup.ts`: the form.

Tests:

- `apps/server/src/clip.test.ts`:
  - signing in, the list, saving a clip;
  - field rules, refusals, CORS, and tokens that don't mix.
- `apps/clipper/src/auth.test.ts`: PKCE, addresses, form values.
- `apps/web/e2e/clipper.spec.ts`:
  - the article heuristic on a news page, a list page and a long page;
  - the extension loaded in Chromium, signing in and saving a selection and an article into
    a database.

On a phone, **Share → Workspace** in the Android and iOS apps saves text and links from other
apps ([phone guide](mobile.md)). The original plan for it is in
[Phase 8](PHASE8.md#web-clipper-47-and-android-capture-46).
