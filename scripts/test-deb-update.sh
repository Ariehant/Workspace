#!/usr/bin/env bash
# The .deb updates itself: build the current version and a newer one, install the current .deb,
# serve the newer one as an update feed, run the installed app with --update-check, and check
# that it refuses the update while the feed isn't signed for the .deb (an AppImage's signature
# doesn't do), then installs the newer .deb once it is. Both builds carry a throwaway update key
# made here (scripts/update-sign.mjs). The app runs as root (sudo), so it installs with dpkg
# straight away, where a person's copy asks for their password (pkexec) first. Run from the
# repository root on Ubuntu; needs sudo and xvfb-run. Used by CI and the release workflow.
#
#   scripts/test-deb-update.sh [desktop | calendar]     (default: desktop)
set -euo pipefail

app="${1:-desktop}"
case "$app" in
  desktop)
    dir=apps/desktop
    filter=@workspace/desktop
    package=workspace-app
    feed_var=WORKSPACE_UPDATE_URL
    data_var=WORKSPACE_DATA_DIR
    channel=latest
    ;;
  calendar)
    dir=apps/calendar
    filter=@workspace/calendar
    package=workspace-calendar
    feed_var=CALENDAR_UPDATE_URL
    data_var=CALENDAR_DATA_DIR
    channel=calendar
    ;;
  *)
    echo "Usage: $0 [desktop | calendar]" >&2
    exit 2
    ;;
esac

work="$(mktemp -d)"
cleanup() { kill "${server_pid:-0}" 2> /dev/null || true; sudo rm -rf "$work"; }
trap cleanup EXIT
current="$(node -p "require('./$dir/package.json').version")"
newer="$(node -p "const [a, b, c] = '$current'.split('-')[0].split('.').map(Number); [a, b, c + 1].join('.')")"
# Built outside dist/, so the release's own packages are left alone.
build() { (cd "$dir" && npx electron-builder --linux deb --publish never \
  "--config.directories.output=$1" > /dev/null); }

# A key of this test's own (the release's packages are already built with the real one).
eval "$(node scripts/update-sign.mjs keypair)"
export UPDATE_SIGNING_KEY UPDATE_PUBLIC_KEY

echo "$app: building $current and $newer…"
pnpm --filter "$filter" exec electron-vite build > /dev/null
build "$work/current"
node scripts/version.mjs set "$newer"
trap 'node scripts/version.mjs set "$current" > /dev/null; cleanup' EXIT
pnpm --filter "$filter" exec electron-vite build > /dev/null
build "$work/newer"
node scripts/version.mjs set "$current" > /dev/null
# The feed as the Release workflow publishes it, under the channel the current version follows
# (a release candidate's: rc, calendar-rc).
track="$channel"
if [[ "$current" == *-* ]]; then
  if [ "$app" = desktop ]; then track=rc; else track="$channel-rc"; fi
fi
mkdir -p "$work/feed" "$work/data"
cp "$work"/newer/*.deb "$work/feed/"
cp "$work/newer/$channel-linux.yml" "$work/feed/$track-linux.yml"

# --reinstall: the same version may be installed already (CI installs the release build first,
# without this test's key), and it must be this build that runs.
sudo apt-get install -y -q --reinstall "$(ls "$work"/current/*.deb)" > /dev/null
version() { dpkg-query -W -f='${Version}' "$package"; }
before="$(version)"
echo "Installed: $package $before"

port=$((20000 + RANDOM % 20000))
python3 -m http.server "$port" --bind 127.0.0.1 --directory "$work/feed" > /dev/null 2>&1 &
server_pid=$!
sleep 1

check() {
  sudo env "$data_var=$work/data" "$feed_var=http://127.0.0.1:$port" \
    xvfb-run -a "$package" --no-sandbox --update-check 2>&1 | grep 'update-check' | tee "$work/log" || true
}
echo "Running $before with a feed signed for the AppImage only…"
node scripts/update-sign.mjs sign "$app" linux "$work/feed/$track-linux.yml"
check
grep -q "update-check: refused $newer" "$work/log"
test "$(version)" = "$before"
echo "Running $before with the feed signed for the .deb…"
node scripts/update-sign.mjs sign "$app" linux-deb "$work/feed/$track-linux.yml"
check
grep -q "update-check: downloaded $newer" "$work/log"

# dpkg runs as the app quits.
for _ in $(seq 1 60); do
  [ "$(version)" = "$newer" ] && break
  sleep 2
done
echo "Installed now: $package $(version)"
test "$(version)" = "$newer"
echo "$app: .deb update ok"
