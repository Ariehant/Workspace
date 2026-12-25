# Contributing

Thanks for helping with Workspace. This page covers setting up, how the repository is laid out,
and what a change needs before it's merged.

## Set up

You need Node.js 22.13 or later (24 LTS recommended) and pnpm 10.

```sh
corepack enable        # pnpm, at the version package.json pins
pnpm install
pnpm dev               # the desktop app with hot reload
```

The build tool, Turborepo, sends anonymous usage data to Vercel unless told not to. CI turns it
off; on your computer, run `pnpm exec turbo telemetry disable` once (or set `DO_NOT_TRACK=1`).

The server's tests start a throwaway Postgres on their own; nothing else needs installing.
Rust is only needed for `native/`, the secure core: see
[Developing Workspace](docs/development.md#the-native-core-optional). For
the end-to-end tests on a machine without a display, use `xvfb-run`.

## Where things are

[Developing Workspace](docs/development.md#architecture) has a map of the packages. In short: `apps/` are the things
you run (desktop, calendar, server, web, the phone apps in `mobile`, and the browser `clipper`), `packages/` are the libraries they share, and `infra/` deploys
the server. The design and the reasons behind it are in [docs/PLAN.md](docs/PLAN.md), and each
phase's plan and notes (what changed from the plan, and why) are in `docs/PHASE*.md`.

## Before you push

Run what CI runs:

```sh
pnpm format:check      # Prettier
pnpm lint              # ESLint, and every link in the Markdown docs
pnpm typecheck
pnpm test              # unit and integration tests
```

If you changed `native/`, run its checks too (CI runs them in the `Native core` workflow;
Miri and fuzzing run weekly):

```sh
cd native
cargo fmt --all --check
cargo clippy --workspace --all-targets --locked -- -D warnings
cargo test --workspace --locked
cd .. && pnpm --filter @workspace/native build:native && pnpm --filter @workspace/native test
```

A change to the sync protocol in `packages/sync` must keep `native/testdata` the same (or
update `ws-proto` with it): `node --experimental-transform-types native/tools/gen-vectors.mjs .`
regenerates the vectors, and CI fails if they differ.

If you changed the UI, the desktop app or the server, run the end-to-end tests too:

```sh
pnpm --filter @workspace/desktop build
pnpm --filter @workspace/web build
xvfb-run -a pnpm test:e2e
pnpm test:e2e:web
```

If you changed the phone apps (`apps/mobile`, or the web app's app build), CI runs them on an
Android emulator and an iOS Simulator; to run them yourself, see
[Building the apps](docs/mobile.md#building-the-apps). A change to the web app's app build is
covered here too by `apps/web/e2e/phone.spec.ts` (`pnpm --filter @workspace/web build:app` first).

## Performance

`packages/perf` generates a large workspace (a page of 10,000 blocks and a database of
50,000 rows with formulas, relations and rollups) and measures it against the budgets in
[`packages/perf/src/budgets.ts`](packages/perf/src/budgets.ts). CI runs both suites on every
pull request and fails on a result over its limit, or 20% slower than the base branch's last
run.

```sh
# The pure code: decode, views, search
pnpm bench

# The app: open, type, filter, scroll, quick find, a first sync
pnpm --filter @workspace/desktop build
cd apps/desktop
PERF=1 xvfb-run -a npx playwright test e2e/perf.spec.ts
```

Set `PERF_RESULTS=<file>` to record the results as JSON, and compare two runs with
`node --experimental-strip-types packages/perf/src/report.ts results.json [baseline.json]`.
`PERF_ROWS` and `PERF_BLOCKS` change the sizes. To profile the app, build it with
`WORKSPACE_NO_MINIFY=1` so function names stay readable.

## Making a release

1. Pick the version (`1.2.3`, or `1.2.3-rc.1` for a release candidate), set it on `main`
   (`node scripts/version.mjs set 1.2.3`, in a pull request), then either:
   - **on GitHub:** Actions → Release → **Run workflow** on `main`, with `v1.2.3`. The workflow
     checks that `main`'s apps are at that version and makes the tag on `main`'s latest commit; or
   - **from a computer:** `git tag v1.2.3 && git push origin v1.2.3`.
2. The [release workflow](.github/workflows/release.yml) sets the version in every app from the
   tag (`node scripts/version.mjs set`), then:
   - builds Workspace (`.deb`, AppImage, Snap, Flatpak) and Workspace Calendar (`.deb`,
     AppImage) on Linux, both apps' Windows installers, both apps for macOS (a universal
     `.dmg`, and the `.zip` a signed app updates from), and the Android app (an `.apk`);
   - checks that the AppImages, the installed `.deb`s and the installed Windows apps update
     themselves to a newer build;
   - installs each package in a clean system (the `.deb`s on Ubuntu 24.04 and 26.04, the
     installers silently on Windows, the Mac apps from their `.dmg` into Applications) and
     starts it;
   - publishes the GitHub release with checksums, then the update feed, then (releases only) the
     apt repository on GitHub Pages (`gh-pages`, under `apt/`) with both `.deb`s.
3. **The update feed** is the `updates` pre-release: small files the apps read
   (`src/main/update-channel.ts` in each), pointing at the versioned release's packages
   (`scripts/update-feed.mjs`). Each app has two channels: Workspace `latest` and `rc`, the
   calendar `calendar` and `calendar-rc`. A release candidate updates only the candidates'
   channels; a release updates both, so people on candidates move up to it.
4. A release candidate is a GitHub pre-release only: no apt repository, no store.
5. **Signing** (required: without these secrets the workflow stops before building):
   - `UPDATE_SIGNING_KEY` signs the update feed. The release builds carry its public half, and the
     AppImages, `.deb`s and Windows apps install an update only when its feed file is signed for
     that app, that platform, that version and that file (`packages/hub/src/update-signature.ts`;
     the Linux feed carries two signatures, the AppImage's and the `.deb`'s). Make the
     key once with `node scripts/update-sign.mjs keypair`, on a computer you trust: store
     `UPDATE_SIGNING_KEY` as the repository secret, and keep a copy offline. Apps only trust the
     key they were built with, so a new key means people install the next version by hand.
   - `GPG_PRIVATE_KEY` (and `GPG_PASSPHRASE`) sign the checksums, the `.deb`, AppImage, `.exe`,
     `.dmg` and `.apk` files and the apt repository.
6. Other secrets:
   - `SNAPCRAFT_STORE_CREDENTIALS` uploads the snap to the stable channel;
   - `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET` build in Workspace Calendar's own Google client
     ([how to make it](docs/google-oauth.md)).
   - An Apple Developer ID signs and notarizes the Mac apps, so Gatekeeper opens them without
     asking and they update themselves: `MAC_CERTIFICATE` (the Developer ID Application
     certificate as a base64 `.p12`), `MAC_CERTIFICATE_PASSWORD`, `MAC_IDENTITY` (its name, as
     `Name (TEAMID)`), and an App Store Connect API key for the notary service: `MAC_NOTARY_KEY`
     (the `.p8` file's text), `MAC_NOTARY_KEY_ID` and `MAC_NOTARY_ISSUER`. Without them the
     Mac apps are signed ad hoc: people open them once with right-click → **Open**, and an
     update is a new `.dmg` to download (the app says when there's one).
   - The Android release key signs the APK, so each release installs over the last:
     `ANDROID_KEYSTORE` (the keystore, base64), `ANDROID_KEYSTORE_PASSWORD`, `ANDROID_KEY_ALIAS`
     and `ANDROID_KEY_PASSWORD`. Make it once, and keep a copy offline: Android takes an update
     only with the same key, so losing it means everyone uninstalls to move to a new one.
     Without it each release's APK is signed with a key made for that release only.

     ```sh
     keytool -genkeypair -keystore workspace.keystore -storetype PKCS12 -alias workspace \
       -keyalg RSA -keysize 3072 -validity 10000
     base64 -w0 workspace.keystore   # → ANDROID_KEYSTORE
     ```

   Without them those steps are skipped, and the workflow log says so.

7. Flathub takes a manifest pull request to its own repository, made by hand for the first
   release; after that, Flathub's bot proposes each update.

Between releases the apps keep the version of the last one; `pnpm lint` checks that they agree.
To try the update path locally: `bash scripts/test-appimage-update.sh desktop` and
`bash scripts/test-deb-update.sh desktop` (or `calendar`; need `xvfb-run`, and the `.deb` one
installs the app with sudo), and on Windows `pwsh scripts/test-windows-update.ps1 -App desktop`. They sign
with a throwaway key of their own. A build without `UPDATE_PUBLIC_KEY` (`pnpm package`, CI's
latest build) doesn't update itself.

The workflows pin third-party actions to commits, with the tag in a comment. To move one to a newer
release, look up the tag's commit (`git ls-remote --tags https://github.com/<owner>/<action>`) and
change both.

## What a change needs

- **Tests** for the behaviour it adds or fixes: unit tests next to the code, and an end-to-end
  test for anything a person does in the app.
- **Docs:** update the user guides in [`docs/`](docs/README.md) when behaviour changes, and the
  current phase's notes when the plan changes.
- **Plain, specific writing:** short sentences, the terms the code and the app use, and no
  marketing words, in code comments and docs alike.
- **No secrets or personal data** in code, tests, fixtures or screenshots.

## Screenshots

The README's screenshots come from a Playwright spec that builds a workspace from the built-in
templates. To make them again after a UI change:

```sh
pnpm --filter @workspace/desktop build
cd apps/desktop
README_SHOTS=../../docs/images xvfb-run -a npx playwright test e2e/readme-shots.spec.ts
```

Workspace Calendar's (`docs/images/calendar-app-*.png`) come from its own spec, against a test
server:

```sh
pnpm --filter @workspace/calendar build
cd apps/calendar
README_SHOTS=../../docs/images xvfb-run -a -s "-screen 0 1920x1080x24" \
  npx playwright test e2e/readme-shots.spec.ts
```

The comments, automations, API, permissions and My tasks screenshots come from the end-to-end
tests that cover those features (`WORKSPACE_SHOTS=<dir>` saves their screenshots). The clipper's
popup (`clipper-popup.png`) comes from `apps/web/e2e/clipper.spec.ts` with
`README_SHOTS=<dir>`.

## Links

`pnpm lint` checks every relative link and `#anchor` in the repository's Markdown files. To check
the external links too (it needs network access):

```sh
pnpm check:links --external
```
