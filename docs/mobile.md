# Workspace on a phone

Workspace works on a phone in three ways:

- **In the phone's browser.** Open your server's address, as on a computer. Below 640 px wide the
  layout changes for a phone (see below). Nothing to install.
- **The Android app.** The same web app in an app (Capacitor), connected to your server, with
  the sign-in kept in the phone's Keystore and **Share → Workspace**
  ([below](#the-android-app)).
- **The iOS app**, for iPhone and iPad: the same, with the sign-in in the Keychain and
  **Share → Workspace**. Until the project has an Apple Developer account you build it yourself
  with Xcode on a Mac ([below](#the-ios-app)).

Each way, the phone is a client of **your server**: what you write is kept on the phone too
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

Not done yet: menus as bottom sheets, a formatting bar above the keyboard, and a list layout for
database tables (tables scroll sideways for now).

## How the apps connect

The apps load the web app from inside themselves (`https://localhost` on Android,
`capacitor://localhost` on iOS), so they aren't on your server's address. Cookies don't work
across that, so the apps sign in like the desktop app does, with a token.

1. **Connect to your server.** On first start, the app asks for your server's address, the one you
   open in a browser (`https://workspace.example.com`; plain `http://` only for addresses on your
   own network). It checks that a Workspace server answers there.
2. **Sign in.** The usual sign-in and sign-up form, against that server. The server makes a
   **phone** session (180 days, renewed as you use it) and gives the app its token. The app keeps
   the token in the Android Keystore (the iOS app: the Keychain).
   Single sign-on (Google, Microsoft, OIDC) isn't offered in the apps yet.
3. **Use it.** Everything goes to your server with the token. Signing out in the app ends the
   phone's session on the server; so does an admin's `reset-password` (it signs you out
   everywhere).

**Change server** on the sign-in screen goes back to step 1. Signing out forgets the token but
keeps the server's address.

**Encrypted teamspaces** open in the apps as in a browser, when the secure core (its WASM) is
built into the app: the phone becomes one of your devices, and a teammate's device hands it the
keys ([encrypted teamspaces](encryption.md)). An app built without the secure core doesn't show
them.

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

## The Android app

**Install it.** Download `Workspace-<version>.apk` from the newest release on
[Releases](https://github.com/Ariehant/Workspace/releases) on the phone (or copy it
over) and open it; Android asks to allow installing apps from wherever you opened it (your file
manager or browser). It needs Android 8 or later. `SHA256SUMS` in the release has its checksum,
signed like the other downloads.

**Updates** are a newer APK, opened the same way: Android installs it over the old one and keeps
your sign-in. That works between releases signed with the same key. Until the project has its
release key, each release's APK is signed with a key of its own, and Android refuses it over an
earlier one ("App not installed"): uninstall the old app first (your pages are on your server;
you sign in again). The release notes say when that's no longer needed.

Between releases, the [latest build](https://github.com/Ariehant/Workspace/releases/tag/latest-build)
of `main` has an APK too, built and tested by CI and signed with a development key: like the
debug build below, uninstall it before installing a release, and the other way round.

To try a build from a pull request, the **CI** workflow's `android-apk` artifact is a debug
build (signed in to GitHub to download it); it won't install over a release, or a release over
it, without uninstalling first.

**First start.** Enter your server's address and sign in ([how it connects](#how-the-apps-connect)).
A server at home on plain `http://` (say `http://192.168.1.20:3000`) works, and the sign-in
screen says it isn't encrypted.

**What the app adds to the web app:**

- **The sign-in is in the Android Keystore,** not in the app's web storage. It stays when the
  app is closed or the phone restarts, until you sign out.
- **The back button** closes what's open first (a menu, a dialog, the sidebar drawer, the
  **Add to** sheet), then goes back a page, then leaves the app.
- **Share → Workspace.** Share text or a link from another app (a browser, a chat) and choose
  **Workspace**: the **Add to** sheet opens with it filled in, a link as the note with its page's
  title. Add it as **a new page** (your private pages) or as a row of a database, the same choice
  as the desktop's quick capture. It works offline too, and syncs when the phone is back online.

Not in the app yet: sharing images and files (text and links only), unlocking with a fingerprint,
single sign-on, `workspace://` links, and notifications. Notifications would go through Google's
push service, so the inbox updates while the app is open instead.

## The iOS app

There's no App Store or TestFlight version yet: both need a paid Apple Developer account. Until
then you put the app on your own iPhone or iPad from Xcode, on a Mac, with your Apple ID (a free
one will do):

1. On the Mac: Xcode 16 or later, Node.js 24 and pnpm. Then, in a copy of this repository:

   ```sh
   pnpm install
   pnpm --filter @workspace/mobile sync      # the web part, copied into the iOS project
   open apps/mobile/ios/App/App.xcodeproj
   ```

2. In Xcode, select the **App** target → **Signing & Capabilities**, and choose your Apple ID's
   team (Xcode → Settings → Accounts adds it); the same for the **ShareExtension** target. If
   Xcode says the bundle identifier is taken, change it to one of your own (say
   `com.yourname.workspace`) in one place: the project's **Build Settings** →
   `WORKSPACE_BUNDLE_ID` (the share extension and the App Group follow it).
3. Connect the iPhone, choose it at the top of the window, and press **Run** (▶). The first time,
   the iPhone asks you to turn on **Developer Mode** (Settings → Privacy & Security) and to trust
   your Apple ID (Settings → General → VPN & Device Management).

With a free Apple ID the app runs for 7 days; then run it from Xcode again (your sign-in and
pages stay). It needs iOS 16 or later.

**First start.** Enter your server's address and sign in, as on Android
([how it connects](#how-the-apps-connect)). The first time it reaches a server on your network,
iOS asks to allow **Local Network** access: allow it, or the app can't reach a server at home. A
server on plain `http://` works, and the sign-in screen says it isn't encrypted.

**What the app adds to the web app:**

- **The sign-in is in the iOS Keychain,** not in the app's web storage, so it stays until you
  sign out.
- **Share → Workspace.** Share text or a link from another app (Safari, a chat) and choose
  **Workspace**: it's kept, and iOS shows **Saved**. The next time you open the app (iOS doesn't
  let a share open it), the **Add to** sheet opens with it filled in, as on Android. Several
  shares before you open the app all wait, oldest first.

**Share → Workspace needs an App Group,** which the share extension and the app both use, and a
free Apple ID can't sign one. So a build for an iPhone leaves it out, and the app installs with
a free Apple ID as above; sharing then says it needs an Apple Developer account. With one, for
both the **App** and **ShareExtension** targets: **Signing & Capabilities** → **+ Capability** →
**App Groups**, with the group `group.` followed by your `WORKSPACE_BUNDLE_ID` (by default
`group.io.github.ariehant.workspace`). The Simulator always has it (the entitlements files in
`App/` and `ShareExtension/`).

Not in the iOS app yet: sharing images and files (text and links only), Face ID or Touch ID
unlock, single sign-on, `workspace://` links, and notifications.

## Building the apps

The apps carry their own copy of the web app, built for that:

```sh
pnpm --filter @workspace/web build:app   # → apps/web/dist-app
```

It's the same app as `build`, with two differences: it starts with **Connect to your server**,
and its content security policy lets it talk to any `https:`/`wss:` server (the web build only
talks to its own server). There's no service worker in it; the app itself is the cache. What only
the apps do (the Keystore, the back button, sharing) is in `apps/mobile/src/bridge.ts`, which only
the app build loads.

`apps/web/e2e/phone.spec.ts` checks it the way the Android app serves it: from
`https://localhost`, against a test server on another address. It connects, signs up, writes a
page, and that page reaches the server.

### Android

You need JDK 21 and the Android SDK with platform 37 (Android Studio has both); Capacitor's
command line needs Node.js 24.

```sh
pnpm --filter @workspace/mobile sync                     # build the web part, copy it into android/
cd apps/mobile/android && ./gradlew assembleDebug        # → app/build/outputs/apk/debug/app-debug.apk
```

Or open `apps/mobile/android` in Android Studio after `sync`. `sync` also writes
`capacitor.settings.gradle` and `app/capacitor.build.gradle`, which aren't committed: run it once
after cloning. The launcher icons and launch screen are drawn by `apps/mobile/scripts/app-icons.py`
from the desktop icon's shapes.

A release build (`./gradlew assembleRelease`, minified by R8) is signed when
`WORKSPACE_ANDROID_KEYSTORE` (the keystore's path), `WORKSPACE_ANDROID_KEYSTORE_PASSWORD`,
`WORKSPACE_ANDROID_KEY_ALIAS` and `WORKSPACE_ANDROID_KEY_PASSWORD` are set; the version comes
from `apps/mobile/package.json` (`1.2.3-rc.4` is version code 1020304, `1.2.3` is 1020399). The
[release workflow](../.github/workflows/release.yml) builds it for every release
([its signing key](../CONTRIBUTING.md#making-a-release)).

`apps/mobile/e2e/android.spec.ts` drives the installed app on an emulator or a phone (`adb
devices`) through its WebView: connect, sign up, write a page, restart (still signed in, nothing
in web storage), the back button, and a share, then checks from a browser that it all reached the
server. CI runs it on an Android 15 emulator for every pull request, then installs the release
build (R8, signed with the debug key) and checks that it starts and shows the connect screen:

```sh
adb install -r apps/mobile/android/app/build/outputs/apk/debug/app-debug.apk
pnpm --filter @workspace/web build && pnpm --filter @workspace/mobile test:android
```

### iOS

You need a Mac with Xcode 16 or later (Capacitor 9: iOS 16, Swift tools 6) and Node.js 24.

```sh
pnpm --filter @workspace/mobile sync          # build the web part, copy it into ios/
open apps/mobile/ios/App/App.xcodeproj         # or build it from the command line:
xcodebuild -project apps/mobile/ios/App/App.xcodeproj -scheme App \
  -destination 'generic/platform=iOS Simulator' build
```

`sync` also writes `ios/App/CapApp-SPM/Package.swift` (the plugins, as Swift packages from
`node_modules`), which isn't committed: run it once after cloning. The version comes from
`apps/mobile/package.json` through `node scripts/version.mjs set`: `MARKETING_VERSION` 1.2.3 and
the build number of the Android version code (`1.2.3-rc.4` is 1020304).

`ios/App/AppUITests` is the app's UI test: connect, sign up, make a workspace, write a page,
still be signed in after a restart, and two shares opening the **Add to** sheet one after the
other. The share sheet is the system's, so the test gives the app the shares at launch (Debug
builds only), which go into the same inbox the share extension writes to
(`ios/App/Shared/ShareInbox.swift`). `apps/mobile/e2e/ios.spec.ts` checks the share extension is
built into the app, starts a test server for the UI test, runs it on a Simulator, then checks from
a browser that the pages reached the server. CI runs it for every pull request on a macOS runner:

```sh
export IOS_SIMULATOR="$(node apps/mobile/scripts/ios-simulator.mjs)"   # picks and boots an iPhone
export IOS_DERIVED_DATA="$PWD/apps/mobile/ios/DerivedData"
xcodebuild build-for-testing -project apps/mobile/ios/App/App.xcodeproj -scheme App \
  -destination "id=$IOS_SIMULATOR" -derivedDataPath "$IOS_DERIVED_DATA"
pnpm --filter @workspace/web build && pnpm --filter @workspace/mobile test:ios
```

## What's next

1. **Android, next steps:** fingerprint or face unlock, and sharing images.
2. **iOS, next steps:** Face ID or Touch ID unlock, and sharing images. TestFlight and the App
   Store come with an Apple Developer account.

No push notifications: they would go through Google's or Apple's push service. The inbox updates
while the app is open.
