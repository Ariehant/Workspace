#!/usr/bin/env bash
# Restore the sync server from a backup that backup.sh wrote: the database and the attachments
# come back as they were then. Everything since is replaced.
#   ./restore.sh <backup.tar.age|.tar.gpg> [--identity <age key file>] [--yes]
# Run it from the folder with docker-compose.yml and .env, with the stack running, on a machine
# that has the private key (age: --identity, or AGE_IDENTITY; GnuPG: in your keyring).
#
# With docker-compose.s3.yml, attachments live in your S3 bucket: restore that with the
# provider's tools (only the database is restored here).
set -euo pipefail
umask 077

archive=""
identity="${AGE_IDENTITY:-}"
yes=0
while [ $# -gt 0 ]; do
  case "$1" in
    --identity) identity="${2:?--identity needs a key file}"; shift 2 ;;
    --yes) yes=1; shift ;;
    -h|--help) sed -n '2,9p' "$0"; exit 0 ;;
    *) [ -z "$archive" ] || { echo "One backup at a time." >&2; exit 1; }; archive="$1"; shift ;;
  esac
done
[ -n "$archive" ] || { echo "Usage: ./restore.sh <backup> [--identity <age key file>] [--yes]" >&2; exit 1; }
[ -f "$archive" ] || { echo "No such file: $archive" >&2; exit 1; }

env_file="${ENV_FILE:-.env}"
compose="docker compose --env-file $env_file ${COMPOSE_FILES:-}"

# Unencrypted only here, in a folder of this user's, and removed however the script ends.
staging="$(mktemp -d "${TMPDIR:-/tmp}/workspace-restore.XXXXXX")"
trap 'rm -rf "$staging"' EXIT

echo "Decrypting..."
case "$archive" in
  *.age)
    command -v age > /dev/null || { echo "age isn't installed." >&2; exit 1; }
    [ -n "$identity" ] || { echo "Give the age key file: --identity <file> (or AGE_IDENTITY)." >&2; exit 1; }
    age --decrypt --identity "$identity" "$archive" | tar -C "$staging" -xf - ;;
  *.gpg)
    command -v gpg > /dev/null || { echo "gpg isn't installed." >&2; exit 1; }
    gpg --batch --decrypt "$archive" | tar -C "$staging" -xf - ;;
  *) echo "Not a backup from backup.sh (.tar.age or .tar.gpg): $archive" >&2; exit 1 ;;
esac
[ -f "$staging/workspace.dump" ] || { echo "No database dump in this backup." >&2; exit 1; }

# A backup from a newer server has tables this one doesn't know.
server_version="$($compose exec -T server workspace-admin schema-version | tr -dc '0-9')"
backup_version="$($compose exec -T postgres pg_restore --data-only --table=schema_migrations --file=- \
  < "$staging/workspace.dump" | awk -F'\t' '/^[0-9]+\t/ { if ($1 > max) max = $1 } END { print max + 0 }')"
echo "Backup at schema version $backup_version; this server knows up to $server_version."
if [ "$backup_version" -gt "$server_version" ]; then
  echo "The backup is from a newer server: update this one first (see Upgrades)." >&2
  exit 1
fi

if [ "$yes" != 1 ]; then
  read -r -p "This replaces everything on this server with the backup. Type 'restore' to go on: " answer
  [ "$answer" = restore ] || { echo "Nothing changed."; exit 1; }
fi

echo "Stopping the server..."
$compose stop server

echo "Restoring the database..."
$compose exec -T postgres pg_restore -U workspace -d workspace --clean --if-exists --no-owner \
  < "$staging/workspace.dump"

if [ -d "$staging/files" ]; then
  echo "Restoring attachments..."
  # Into the server's volume, through a one-off container of its image (the server is
  # stopped): what's there is replaced, and the files are the server user's again.
  tar -C "$staging/files" -cf - . |
    $compose run --rm --no-deps -T --user root --entrypoint sh server \
      -c 'find /data/files -mindepth 1 -delete && tar -C /data/files -xf - && chown -R node:node /data/files'
fi

echo "Starting the server (it applies any newer migrations)..."
$compose up -d --wait server
echo "Restored from $(basename "$archive")."
