# Workspace on a phone

Workspace works on a phone in two ways:

- **In the phone's browser.** Open your server's address, as on a computer. Below 640 px wide the
  layout changes for a phone (see below). Nothing to install.
- **The Android and iOS apps.** They wrap the same web app (Capacitor) and connect to your server.
  The Android app is the next step after this one, then iOS; see [the plan](#whats-next).

Either way the phone is a client of **your server**: what you write is kept on the phone too
(the same offline cache as the web app) and sent when it's back online. There's no phone-only
workspace.

## The phone layout

On a screen narrower than 640 px:

<p>
  <img src="images/phone-page.png" alt="A page on a phone: the sidebar is hidden and the page fills the screen" width="260" />
  <img src="images/phone-drawer.png" alt="The sidebar opened as a drawer over the page, which is dimmed behind it" width="260" />
</p>

- **The sidebar is a drawer.** It's closed when the app opens, so the page has the whole screen.
  Tap **Open sidebar** (the `»` at the top left) to show it. Tap outside it, press Escape, or open
  anything from it, and it closes. On a computer, the sidebar stays as it was (pinned or hidden,
  remembered).
- **Notches and home indicators.** The app keeps clear of the status bar, a notch and the home
  bar (`viewport-fit=cover` and the screen's safe-area insets).
- **Fingers, not a mouse.** On a touch screen, menu items are at least 44 px high and buttons at
  least 32 px.
- **The keyboard.** When the on-screen keyboard opens, the page shrinks to the space above it
  (`interactive-widget=resizes-content`) instead of sliding under it.

Not done yet (they come with the apps): menus as bottom sheets, a formatting bar above the
keyboard, and a list layout for database tables (tables scroll sideways for now).

## How the apps connect

The apps load the web app from inside themselves (`https://localhost` on Android,
`capacitor://localhost` on iOS), so they aren't on your server's address. Cookies don't work
across that, so the apps sign in like the desktop app does, with a token.

1. **Connect to your server.** On first start, the app asks for your server's address, the one you
   open in a browser (`https://workspace.example.com`; plain `http://` only for addresses on your
   own network). It checks that a Workspace server answers there.
2. **Sign in.** The usual sign-in and sign-up form, against that server. The server makes a
   **phone** session (180 days, renewed as you use it) and gives the app its token. The app keeps
   the token on the phone; the apps will move it to the Android Keystore or the iOS Keychain.
   Single sign-on (Google, Microsoft, OIDC) isn't offered in the apps yet.
3. **Use it.** Everything goes to your server with the token. Signing out in the app ends the
   phone's session on the server; so does an admin's `reset-password` (it signs you out
   everywhere).

**Change server** on the sign-in screen goes back to step 1. Signing out forgets the token but
keeps the server's address.

### What the server allows

- **CORS for the apps only.** The server answers cross-origin requests from exactly
  `https://localhost` and `capacitor://localhost`, with a token, never with cookies
  (`Access-Control-Allow-Credentials` is never sent). A request from those origins that carries a
  cookie is treated as signed out. Other origins get no CORS headers at all.
- **Sync.** A web page's socket can't send a token header, so the app first asks for a **sync
  ticket** (`POST /api/sync/ticket`, with the token) and opens `/api/sync/<workspace>?ticket=…`.
  A ticket works once and only for 30 seconds; it's kept only in the server's memory.
- **Images and files.** An `<img>` can't send a token either, so the app asks for a **media link
  key** (`POST /api/auth/media-token`, with the token) and adds `?media=…` to file addresses. The
  key is good for 6 hours, only for reading files you could read anyway, and only while the
  session is: once the session ends (signing out, or `reset-password`) the key stops working.

Both endpoints refuse anything but a token (`400 bearer_only`), so a web page with your cookie
can't get either. See [Security](security.md#phone-apps) for more.

## Building the app's web part

The apps carry their own copy of the web app, built for that:

```sh
pnpm --filter @workspace/web build:app   # → apps/web/dist-app
```

It's the same app as `build`, with two differences: it starts with **Connect to your server**,
and its content security policy lets it talk to any `https:`/`wss:` server (the web build only
talks to its own server). There's no service worker in it; the app itself is the cache.

`apps/web/e2e/phone.spec.ts` checks it the way the Android app serves it: from
`https://localhost`, against a test server on another address. It connects, signs up, writes a
page, and that page reaches the server.

## What's next

1. **Android** (`apps/mobile`): the Capacitor project around `dist-app`, the token in the Android
   Keystore, fingerprint or face unlock, the back button, **Share → Workspace** for links, text
   and images, and an APK in each release.
2. **iOS**: the same for iPhone and iPad, with Face ID or Touch ID and a share extension. Without
   an Apple Developer account it runs only from Xcode on your own phone; TestFlight and the App
   Store come when there is one.

No push notifications: they would go through Google's or Apple's push service. The inbox updates
while the app is open.
