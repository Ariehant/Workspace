#!/usr/bin/env bash
# A built Mac app is universal (Intel and Apple Silicon) all through, and its signature holds.
#
#   bash scripts/check-mac-app.sh <path/to/App.app> <executable name>
#
# Every Mach-O file inside (the app, Electron's helpers and frameworks, native modules) must
# carry both architectures; a module built for one would crash the app on the other kind of Mac.
set -euo pipefail
app="$1"
exe="$2"

archs="$(lipo -archs "$app/Contents/MacOS/$exe")"
echo "$exe: $archs"
[[ "$archs" == *x86_64* && "$archs" == *arm64* ]] || {
  echo "$exe isn't universal" >&2
  exit 1
}

bad=0
while IFS= read -r -d '' file; do
  if [[ "$(file -b "$file")" == *Mach-O* ]]; then
    a="$(lipo -archs "$file" 2>/dev/null || true)"
    if [[ "$a" != *x86_64* || "$a" != *arm64* ]]; then
      echo "only $a: ${file#"$app"/}" >&2
      bad=1
    fi
  fi
done < <(find "$app/Contents" -type f \( -perm -u+x -o -name '*.node' -o -name '*.dylib' \) -print0)
[[ $bad -eq 0 ]] || exit 1

codesign --verify --deep --strict --verbose=2 "$app"
codesign -dv --verbose=2 "$app" 2>&1 | grep -E '^(Identifier|Format|Signature|Authority|TeamIdentifier)='
