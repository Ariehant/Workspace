#!/usr/bin/env bash
# The restore drill: start the Compose stack (attachments on its volume), seed a workspace, back
# it up with infra/backup.sh, wipe every volume, start it empty, restore with infra/restore.sh,
# and check that the account, the page and the attachment are back. CI runs it; run it yourself
# from the repository's root, with Docker, age and the `workspace-server:latest` image built
# (`docker build -f apps/server/Dockerfile -t workspace-server:latest .`). It takes the stack's
# ports (80, 443) and removes its volumes when it ends: don't run it next to a real server.
set -euo pipefail

root="$(cd "$(dirname "$0")/.." && pwd)"
work="$(mktemp -d "${TMPDIR:-/tmp}/workspace-drill.XXXXXX")"
export ENV_FILE="$work/drill.env"
compose="docker compose --env-file $ENV_FILE"
cd "$root/infra"

cleanup() {
  $compose down -v > /dev/null 2>&1 || true
  rm -rf "$work"
}
trap cleanup EXIT

age-keygen -o "$work/key.txt" 2> /dev/null
printf 'SERVER_IMAGE=workspace-server:latest\nDOMAIN=localhost\nSIGNUP=open\nPOSTGRES_PASSWORD=drill-password\nBACKUP_AGE_RECIPIENT=%s\n' \
  "$(age-keygen -y "$work/key.txt")" > "$ENV_FILE"

start() {
  $compose up -d --no-build --wait
  for _ in $(seq 1 30); do curl -skf https://localhost/api/ready > /dev/null && break; sleep 2; done
  # A new caddy-data volume has a new local CA.
  $compose cp caddy:/data/caddy/pki/authorities/local/root.crt "$work/caddy-root.crt"
}
drill() {
  echo "== $1"
  (cd "$root" && DRILL_URL=https://localhost DRILL_PHASE="$1" DRILL_STATE="$work/state.json" \
    NODE_EXTRA_CA_CERTS="$work/caddy-root.crt" \
    pnpm --filter @workspace/server exec vitest run src/restore.drill.test.ts)
}

start
drill seed
./backup.sh "$work/backups"
$compose down -v
start
drill wiped
./restore.sh "$work"/backups/workspace-*.tar.age --identity "$work/key.txt" --yes
drill verify
echo "The restore drill passed."
