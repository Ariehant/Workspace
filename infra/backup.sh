#!/usr/bin/env bash
# Back up the sync server: a Postgres dump and the attachments, in one archive encrypted to a
# public key, readable only by the user running this.
#   ./backup.sh [target-dir]   (run from the folder with docker-compose.yml and .env)
#
# The key comes from the environment or .env, one of:
#   BACKUP_AGE_RECIPIENT=age1...     an age public key (https://age-encryption.org)
#   BACKUP_GPG_RECIPIENT=<key id>    a GnuPG public key in this user's keyring
# Only the public key is needed here: keep the private key off this server, so a copy of the
# backups taken from it can't be read.
#
# With docker-compose.s3.yml, attachments live in your S3 bucket: back that up with the
# provider's tools (e.g. `mc mirror` or `aws s3 sync`) instead.
set -euo pipefail
umask 077

env_file="${ENV_FILE:-.env}"
setting() {
  local name="$1" value="${!1:-}"
  if [ -z "$value" ] && [ -f "$env_file" ]; then
    value="$(grep -E "^${name}=" "$env_file" | tail -n 1 | cut -d= -f2- | sed -E "s/^['\"]|['\"]$//g")"
  fi
  printf '%s' "$value"
}

age_recipient="$(setting BACKUP_AGE_RECIPIENT)"
gpg_recipient="$(setting BACKUP_GPG_RECIPIENT)"
if [ -n "$age_recipient" ]; then
  command -v age > /dev/null || { echo "BACKUP_AGE_RECIPIENT is set, but age isn't installed." >&2; exit 1; }
  encrypt() { age --encrypt --recipient "$age_recipient"; }
  extension=age
elif [ -n "$gpg_recipient" ]; then
  command -v gpg > /dev/null || { echo "BACKUP_GPG_RECIPIENT is set, but gpg isn't installed." >&2; exit 1; }
  encrypt() { gpg --batch --yes --trust-model always --encrypt --recipient "$gpg_recipient" --output -; }
  extension=gpg
else
  echo "Backups are encrypted: set BACKUP_AGE_RECIPIENT (an age public key) or" >&2
  echo "BACKUP_GPG_RECIPIENT (a GnuPG key id) in $env_file. See docs/self-hosting.md, Backups." >&2
  exit 1
fi

target="${1:-./backups}"
mkdir -p "$target"
chmod 700 "$target"
compose="docker compose --env-file $env_file"
# Unencrypted only here, in a folder of this user's, and removed however the script ends.
staging="$(mktemp -d "${TMPDIR:-/tmp}/workspace-backup.XXXXXX")"
trap 'rm -rf "$staging"' EXIT

echo "Dumping the database..."
$compose exec -T postgres pg_dump -U workspace -Fc workspace > "$staging/workspace.dump"

echo "Copying attachments..."
$compose cp server:/data/files "$staging/files"

out="$target/workspace-$(date +%Y-%m-%d_%H%M%S).tar.$extension"
echo "Encrypting..."
tar -C "$staging" -cf - workspace.dump files | encrypt > "$out.partial"
mv "$out.partial" "$out"
chmod 600 "$out"

echo "Backup written to $out"
if [ "$extension" = age ]; then decrypt="age --decrypt --identity <your key file> $(basename "$out")"; else decrypt="gpg --decrypt $(basename "$out")"; fi
echo "Restore, where the private key is:"
echo "  $decrypt | tar -xf -"
echo "  docker compose exec -T postgres pg_restore -U workspace -d workspace --clean < workspace.dump"
echo "  docker compose cp files/. server:/data/files"
