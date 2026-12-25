# Privacy policy

_Workspace and Workspace Calendar (desktop apps), the Workspace phone apps (Android, iOS) and
the Workspace web clipper. Last updated: 25 December 2026._

**In short: your data stays on your computer, and on servers you choose to connect. Nothing is
sent to us.**

## What the apps keep, and where

- **Your work** (pages, databases, files, calendars and events) is stored on your computer, in
  the app's data folder. If you connect a Workspace server, it syncs with that server, which you
  or your organization run.
- **Sign-ins** (to a Workspace server, Google, a CalDAV server) are stored on your computer,
  encrypted with your system's keyring where there is one.
- **The phone apps** keep your sign-in to your Workspace server in the phone's Android Keystore
  or iOS Keychain, and a copy of the pages you open for when you're offline. They talk only to
  the server you enter. Sharing to Workspace from another app sends only what you share, to that
  server.
- **The web clipper** reads a web page only when you click it, and sends only what you choose to
  save, to your Workspace server. Its sign-in can only list databases and add rows.
- **Logs** (Workspace Calendar) are on your computer. They never contain tokens or the contents
  of your events.
- **No analytics, no tracking, no advertising.** The apps don't send usage data anywhere.
- **Updates:** the apps download update information and new versions from the project's GitHub
  releases. GitHub sees your IP address when they do; nothing else is sent.
- **A server on this computer** (Windows and Mac): when you set one up, Workspace downloads
  PostgreSQL once from the npm registry (`registry.npmjs.org`), which sees your IP address;
  nothing else is sent. On Linux, the server's image comes from GitHub's container registry.

## Google user data

If you choose to connect a Google account:

- **Workspace Calendar** asks to see your list of calendars and to read and change their
  events. It shows them, and sends the changes you make. It keeps a copy of the events you chose
  on your computer, so it works offline.
- **Workspace** doesn't sign in to Google itself. Google's apps (Drive, Gmail, Docs, Sheets,
  Slides, Calendar, Chat and Tasks) are your server's integrations: you connect your own account there, and your server talks to Google for you
  (see the [integrations guide](docs/integrations.md)).
- Data from Google goes only between your computer and Google. It isn't sent to the developers
  or to anyone else, isn't used for advertising, and isn't used to train any model.
- You can disconnect at any time: **Disconnect** (Workspace, Settings → Integrations) or remove
  the account (Workspace Calendar, its ⋯ menu). That removes the sign-in and the copied data
  from your computer. You can also remove the apps' access in your
  [Google account](https://myaccount.google.com/permissions).

The apps' use and transfer of information received from Google APIs adheres to the
[Google API Services User Data Policy](https://developers.google.com/terms/api-services-user-data-policy),
including the Limited Use requirements.

## Contact

Questions: open an issue on the project's [GitHub repository](https://github.com/Ariehant/Workspace).
