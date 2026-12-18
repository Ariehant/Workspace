#!/usr/bin/env bash
# One command from nothing to a running Workspace server.
#
# On a server with a domain whose DNS points at it (HTTPS from Let's Encrypt):
#   curl -fsSL https://raw.githubusercontent.com/Ariehant/Workspace/main/infra/install.sh \
#     | sudo bash -s -- --domain notes.example.com
#
# On this computer only, at http://localhost:3000:
#   curl -fsSL https://raw.githubusercontent.com/Ariehant/Workspace/main/infra/install.sh \
#     | sudo bash -s -- --local
#
# It installs Docker if it's missing (Linux), writes the settings with new random secrets
# (kept when you run it again), downloads the prebuilt server and starts it, then waits until
# it answers. The first account you create on it becomes the admin. Running it again upgrades
# the server to the newest image and keeps your data.
#
# Options:
#   --domain NAME   serve https://NAME (needs ports 80 and 443 open to the internet)
#   --local         serve http://localhost:PORT, reachable from this computer only
#   --port N        the local port (default 3000; --local only)
#   --dir DIR       where the settings live (default /opt/workspace, or /opt/workspace-local)
#   --image IMAGE   the server image (default: the newest release, else the newest build of main)
#   --from DIR      take the compose files from DIR instead of downloading them
#   --ref REF       the git branch or tag to download the compose files from (default main)
#   --owner USER    give USER the settings folder afterwards (the desktop app uses this)
#   --action WHAT   only start, stop, restart, apply (start with the current settings) or
#                   report the status of a server set up before (--local; the desktop app's
#                   Start / Stop / Restart when its account can't use Docker)
set -euo pipefail

REPO=Ariehant/Workspace
IMAGE_REPO=ghcr.io/ariehant/workspace-server

mode=""
domain=""
dir=""
port=3000
image=""
from=""
ref=main
owner=""
action=""

say() { printf '==> %s\n' "$*"; }
fail() {
  printf 'Error: %s\n' "$*" >&2
  exit 1
}

while [ $# -gt 0 ]; do
  case "$1" in
    --domain)
      mode=domain
      domain="${2:-}"
      shift 2 || fail "--domain needs a name"
      ;;
    --local)
      mode=local
      shift
      ;;
    --port)
      port="${2:-}"
      shift 2 || fail "--port needs a number"
      ;;
    --dir)
      dir="${2:-}"
      shift 2 || fail "--dir needs a folder"
      ;;
    --image)
      image="${2:-}"
      shift 2 || fail "--image needs a name"
      ;;
    --from)
      from="${2:-}"
      shift 2 || fail "--from needs a folder"
      ;;
    --ref)
      ref="${2:-}"
      shift 2 || fail "--ref needs a branch or tag"
      ;;
    --owner)
      owner="${2:-}"
      shift 2 || fail "--owner needs a user"
      ;;
    --action)
      action="${2:-}"
      shift 2 || fail "--action needs start, stop, restart, apply or status"
      ;;
    -h | --help)
      echo "Usage: install.sh --domain NAME | --local [--port N] [--dir DIR] [--image IMAGE]"
      echo "See the comments at the top of the script for every option."
      exit 0
      ;;
    *) fail "unknown option $1 (try --help)" ;;
  esac
done

[ -n "$mode" ] || fail "say where it runs: --domain notes.example.com, or --local (try --help)"
if [ "$mode" = domain ]; then
  [[ "$domain" =~ ^[A-Za-z0-9]([A-Za-z0-9.-]*[A-Za-z0-9])?$ ]] || fail "not a domain name: $domain"
fi
[[ "$port" =~ ^[0-9]{2,5}$ ]] || fail "not a port: $port"
[ -n "$dir" ] || { [ "$mode" = domain ] && dir=/opt/workspace || dir=/opt/workspace-local; }

# --- Docker -------------------------------------------------------------------------------

docker_ok() { docker info > /dev/null 2>&1; }

# --- Start, stop, restart or the status of a server set up before -------------------------

# Teammates over SSH: the gateway's compose file, when it's next to the main one.
ssh_file() { [ -f "$dir/docker-compose.ssh.yml" ] && printf '%s' "-f $dir/docker-compose.ssh.yml"; }

if [ -n "$action" ]; then
  [ "$mode" = local ] || fail "--action works with --local"
  case "$action" in
    start | stop | restart | apply | status) ;;
    *) fail "unknown action $action (start, stop, restart, apply or status)" ;;
  esac
  [ -f "$dir/docker-compose.yml" ] && [ -f "$dir/.env" ] || fail "no server is set up in $dir"
  if ! docker_ok; then
    [ "$(id -u)" = 0 ] || fail "Docker isn't usable by $(id -un): run this with sudo"
    command -v docker > /dev/null 2>&1 || fail "Docker isn't installed"
    if [ "$action" != status ] && command -v systemctl > /dev/null 2>&1; then
      say "Starting Docker"
      systemctl start docker || true
      for _ in $(seq 1 30); do
        if docker_ok; then break; fi
        sleep 1
      done
    fi
    docker_ok || fail "Docker doesn't answer (try: sudo systemctl status docker)"
  fi
  compose() { docker compose --project-directory "$dir" -f "$dir/docker-compose.yml" $(ssh_file) --env-file "$dir/.env" "$@"; }
  case "$action" in
    start | apply)
      say "Starting the server"
      compose up -d --remove-orphans
      ;;
    stop)
      say "Stopping the server"
      compose stop
      ;;
    restart)
      say "Restarting the server"
      compose restart
      ;;
    status) compose ps --all --format json ;;
  esac
  [ -z "$owner" ] || chown -R "$owner" "$dir"
  exit 0
fi

if ! docker_ok; then
  [ "$(id -u)" = 0 ] || fail "Docker isn't usable by $(id -un): run this with sudo"
  if ! command -v docker > /dev/null 2>&1; then
    [ "$(uname -s)" = Linux ] || fail "install Docker Desktop first: https://www.docker.com/products/docker-desktop/"
    say "Installing Docker"
    command -v curl > /dev/null 2>&1 || fail "curl is needed to install Docker"
    curl -fsSL https://get.docker.com | sh
  fi
  if command -v systemctl > /dev/null 2>&1; then
    say "Starting Docker"
    systemctl enable --now docker > /dev/null 2>&1 || systemctl start docker || true
  fi
  for _ in $(seq 1 30); do
    if docker_ok; then break; fi
    sleep 1
  done
  docker_ok || fail "Docker is installed but doesn't answer (try: sudo systemctl status docker)"
fi
docker compose version > /dev/null 2>&1 || fail "Docker Compose is missing (install the docker-compose-plugin package)"

# --- The files ----------------------------------------------------------------------------

mkdir -p "$dir"
# Run from a clone (bash infra/install.sh): its files. Piped into bash: none.
here=""
[ -z "${BASH_SOURCE[0]:-}" ] || here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
fetch() { # fetch NAME DEST
  if [ -n "$from" ]; then
    [ -f "$from/$1" ] || fail "$from/$1 is missing"
    [ "$from/$1" -ef "$2" ] || cp "$from/$1" "$2"
  elif [ -n "$here" ] && [ -f "$here/$1" ] && [ -f "$here/install.sh" ]; then
    [ "$here/$1" -ef "$2" ] || cp "$here/$1" "$2"
  else
    curl -fsSL "https://raw.githubusercontent.com/$REPO/$ref/infra/$1" -o "$2" || fail "couldn't download $1"
  fi
}
if [ "$mode" = domain ]; then
  fetch docker-compose.yml "$dir/docker-compose.yml"
  fetch Caddyfile "$dir/Caddyfile"
else
  fetch docker-compose.local.yml "$dir/docker-compose.yml"
fi
# Backups and restores run from this folder too (docs/self-hosting.md, Backups).
for script in backup.sh restore.sh; do
  fetch "$script" "$dir/$script"
  chmod +x "$dir/$script"
done

# .env: secrets made once and kept; the rest set from the options.
env="$dir/.env"
touch "$env"
chmod 600 "$env"
get_env() { sed -n "s/^$1=//p" "$env" | tail -n 1; }
set_env() {
  local rest
  rest="$(grep -v "^$1=" "$env" || true)"
  printf '%s\n%s=%s\n' "$rest" "$1" "$2" | sed '/^$/d' > "$env.new"
  chmod 600 "$env.new"
  mv "$env.new" "$env"
}
secret() { head -c 48 /dev/urandom | base64 | tr -d '\n/+=' | cut -c1-40; }
[ -n "$(get_env POSTGRES_PASSWORD)" ] || set_env POSTGRES_PASSWORD "$(secret)"
[ -n "$(get_env SECRETS_KEY)" ] || set_env SECRETS_KEY "$(secret)"
[ -n "$(get_env SIGNUP)" ] || set_env SIGNUP invite
if [ "$mode" = domain ]; then
  set_env DOMAIN "$domain"
else
  set_env PORT "$port"
fi

# --- The server image ---------------------------------------------------------------------

say "Downloading the server"
pulled=""
for candidate in "$image" "$(get_env SERVER_IMAGE)" "$IMAGE_REPO:latest" "$IMAGE_REPO:main"; do
  [ -n "$candidate" ] || continue
  # Offline, an image downloaded before will do.
  if docker pull "$candidate" || docker image inspect "$candidate" > /dev/null 2>&1; then
    pulled="$candidate"
    break
  fi
  [ -z "$image" ] || fail "couldn't download $image"
done
[ -n "$pulled" ] || fail "couldn't download the server image from $IMAGE_REPO"
set_env SERVER_IMAGE "$pulled"

# --- Start --------------------------------------------------------------------------------

say "Starting the server"
compose() { docker compose --project-directory "$dir" -f "$dir/docker-compose.yml" $(ssh_file) --env-file "$env" "$@"; }
compose pull --quiet --ignore-pull-failures || true
say "Waiting for the server"
compose up -d --remove-orphans --wait --wait-timeout 300 || fail "the server didn't start (see: docker compose -f $dir/docker-compose.yml logs server)"

[ -z "$owner" ] || chown -R "$owner" "$dir"

if [ "$mode" = domain ]; then
  url="https://$domain"
  # Caddy gets the certificate in the first seconds (for localhost, its own CA: -k).
  answered=""
  insecure=""
  [ "$domain" != localhost ] || insecure=-k
  if command -v curl > /dev/null 2>&1; then
    for _ in $(seq 1 12); do
      if curl -fsS $insecure --max-time 10 "$url/api/ready" > /dev/null 2>&1; then
        answered=1
        break
      fi
      sleep 5
    done
  else
    answered=1
  fi
  if [ -z "$answered" ]; then
    echo "The server runs, but $url doesn't answer yet: check that the domain's DNS points at"
    echo "this machine and that ports 80 and 443 are open. Caddy keeps trying for a certificate."
  fi
else
  url="http://localhost:$port"
fi

cat << EOF

Workspace is running at $url
  1. Open it in a browser (or in the desktop app: Sync, then enter $url).
  2. Create your account: the first one becomes the server's admin.
Settings: $env   Upgrade: run this script again.
EOF
