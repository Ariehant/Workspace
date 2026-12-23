#!/usr/bin/env bash
# Start a Mac app from its mounted .dmg, as built (a file CI made has no quarantine flag, so
# Gatekeeper's first-open prompt doesn't come up). `--smoke-test` waits for the window to
# render, then exits 0.
#
#   bash scripts/smoke-mac-dmg.sh <file.dmg> <App.app> <executable name>
set -euo pipefail
dmg="$1"
app="$2"
exe="$3"

mnt="$(mktemp -d)"
hdiutil attach "$dmg" -nobrowse -readonly -mountpoint "$mnt" > /dev/null
trap 'hdiutil detach "$mnt" -force > /dev/null || true' EXIT
test -L "$mnt/Applications" || {
  echo "The .dmg has no link to Applications" >&2
  exit 1
}
"$mnt/$app/Contents/MacOS/$exe" --smoke-test
echo "smoke-test: $app from $(basename "$dmg") passed"
