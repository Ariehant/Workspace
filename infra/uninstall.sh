#!/usr/bin/env bash
# Remove Workspace from an Ubuntu computer, in one go: the Workspace app, Workspace Calendar,
# a server on this computer (the desktop app's, or one set up with install.sh), and everything
# they keep. Run it as yourself (it asks for your password with sudo when it needs it):
#
#   curl -fsSL https://raw.githubusercontent.com/Ariehant/Workspace/main/infra/uninstall.sh | bash
#
# Options:
#   --dry-run        only list what would be removed; change nothing
#   --keep-data      keep your workspaces (notes, files, calendars, the server's database);
#                    remove the apps and the server's containers only
#   --remove-docker  also remove Docker itself, with every container, image and volume on this
#                    computer, not just Workspace's (only if nothing else here uses Docker)
#   --yes            don't ask before removing (for scripts)
#
# What it removes:
#   - the apps: the .deb packages (workspace-app, workspace-calendar), the Snap and Flatpak, and
#     AppImages in ~/Applications, ~/Downloads, ~/Desktop and ~/.local/bin
#   - the apt repository and its key, and the AppImage's AppArmor profile
#   - start at login, launcher entries and the update downloads
#   - your data: ~/.local/share/workspace-app (the workspace, its files, the local server's
#     settings), ~/.local/share/workspace-hub, ~/.config/Workspace and
#     ~/.config/Workspace Calendar, and the apps' keys in the system keyring
#   - the servers: the Docker containers, volumes (the database and attachments) and the
#     server image of workspace-local (the desktop app's server) and workspace (install.sh with
#     a domain), and /opt/workspace and /opt/workspace-local
#
# Not on this computer, so not removed: a server on a VPS (run this script there too), copies on
# other computers, and the Workspace entry you pasted into an AI app's settings (Connect AI).
set -euo pipefail

dry=false
keep=false
docker_too=false
yes=false
for arg in "$@"; do
  case "$arg" in
    --dry-run) dry=true ;;
    --keep-data) keep=true ;;
    --remove-docker) docker_too=true ;;
    --yes | -y) yes=true ;;
    -h | --help)
      sed -n '2,/^set -euo/p' "$0" | sed '$d; s/^# \{0,1\}//'
      exit 0
      ;;
    *)
      echo "Unknown option: $arg (see --help)" >&2
      exit 2
      ;;
  esac
done

say() { printf '==> %s\n' "$*"; }
note() { printf '    %s\n' "$*"; }

# Whose home: yours, even when started with sudo.
user="${SUDO_USER:-$(id -un)}"
home="$(getent passwd "$user" | cut -d: -f6)"
if [ -z "$home" ] || [ ! -d "$home" ]; then
  echo "Can't find the home folder of $user." >&2
  exit 1
fi
data_home="${XDG_DATA_HOME:-$home/.local/share}"
config_home="${XDG_CONFIG_HOME:-$home/.config}"
cache_home="${XDG_CACHE_HOME:-$home/.cache}"

if [ "$(id -u)" -eq 0 ]; then
  sudo() { "$@"; }
elif ! command -v sudo > /dev/null 2>&1; then
  echo "This needs sudo (or run it as root)." >&2
  exit 1
fi

# Run a command, or only show it with --dry-run.
run() {
  if $dry; then
    printf '    would run: %s\n' "$*"
  else
    "$@"
  fi
}

# The same, without its output.
runq() {
  if $dry; then
    printf '    would run: %s\n' "$*"
  else
    "$@" > /dev/null
  fi
}

# Remove paths that are there (with sudo: a server's files can belong to root).
remove() {
  local path
  for path in "$@"; do
    [ -e "$path" ] || [ -L "$path" ] || continue
    if $dry; then
      note "would remove $path"
    else
      sudo rm -rf -- "$path"
      note "removed $path"
    fi
  done
}

installed() { [ "$(dpkg-query -W -f='${Status}' "$1" 2> /dev/null)" = 'install ok installed' ]; }

# Docker, as this account or with sudo; nothing when Docker isn't here.
docker_cmd=()
if command -v docker > /dev/null 2>&1; then
  if docker info > /dev/null 2>&1; then
    docker_cmd=(docker)
  elif sudo -n true 2> /dev/null || [ "$(id -u)" -eq 0 ] || ! $dry; then
    docker_cmd=(sudo docker)
  fi
fi
dock() { "${docker_cmd[@]}" "$@"; }
# Docker that doesn't answer (not running): as good as none here.
if [ ${#docker_cmd[@]} -gt 0 ] && ! $dry && ! dock info > /dev/null 2>&1; then
  docker_cmd=()
fi

# --- What's here -------------------------------------------------------------------------------
echo "Workspace uninstaller, for $user ($home)"
$dry && echo "Dry run: nothing is changed."
echo
echo "This removes the Workspace app, Workspace Calendar and the Workspace servers on this computer."
if $keep; then
  echo "Your workspaces and the servers' databases are kept (--keep-data)."
else
  echo "It also DELETES your workspaces: notes, databases, files, calendars and the servers'"
  echo "databases. This can't be undone. Back up first: Workspace menu (top of the sidebar) ->"
  echo "Back up, or run this with --keep-data."
fi
$docker_too && echo "With --remove-docker: Docker itself and EVERYTHING in it goes too."
echo

if ! $dry && ! $yes; then
  if [ -r /dev/tty ]; then
    printf 'Type "remove" to go on: '
    { read -r answer < /dev/tty; } 2> /dev/null || answer=""
  else
    answer=""
  fi
  [ "$answer" = remove ] || {
    echo "Nothing was changed."
    exit 1
  }
  # Ask for the password once, at the start.
  [ "$(id -u)" -eq 0 ] || sudo -v
fi

# --- 1. Quit the apps and the local hub --------------------------------------------------------
say "Quitting the apps"
pids="$(pgrep -u "$user" -f '/opt/Workspace|workspace-app|workspace-calendar|\.mount_Worksp' || true)"
pids="$(printf '%s\n' "$pids" | grep -vx -e "$$" -e "$PPID" -e '' || true)"
if [ -n "$pids" ]; then
  # shellcheck disable=SC2086 # one PID per word
  run kill $pids 2> /dev/null || true
  $dry || sleep 2
  # shellcheck disable=SC2086
  $dry || kill -9 $pids 2> /dev/null || true
else
  note "none running"
fi

# --- 2. The servers on this computer -----------------------------------------------------------
say "Removing the Workspace servers on this computer"
if [ ${#docker_cmd[@]} -eq 0 ]; then
  note "Docker isn't here (or isn't running): no server containers to remove"
else
  for project in workspace-local workspace; do
    containers="$(dock ps -aq --filter "label=com.docker.compose.project=$project" 2> /dev/null || true)"
    volumes="$(dock volume ls -q --filter "label=com.docker.compose.project=$project" 2> /dev/null || true)"
    networks="$(dock network ls -q --filter "label=com.docker.compose.project=$project" 2> /dev/null || true)"
    [ -n "$containers$volumes$networks" ] || continue
    note "$project:"
    # shellcheck disable=SC2086
    [ -z "$containers" ] || runq "${docker_cmd[@]}" rm -f $containers
    # shellcheck disable=SC2086
    [ -z "$networks" ] || runq "${docker_cmd[@]}" network rm $networks || true
    if $keep; then
      [ -z "$volumes" ] || note "kept its volumes (the database and attachments): $(printf '%s ' "$volumes" | tr '\n' ' ')"
    else
      # shellcheck disable=SC2086
      [ -z "$volumes" ] || runq "${docker_cmd[@]}" volume rm -f $volumes
    fi
  done
  images="$(dock images -q ghcr.io/ariehant/workspace-server 2> /dev/null | sort -u || true)"
  # shellcheck disable=SC2086
  [ -z "$images" ] || runq "${docker_cmd[@]}" rmi -f $images || true
  # The database and proxy images, unless something else uses them.
  for image in postgres:16 caddy:2; do
    dock image inspect "$image" > /dev/null 2>&1 || continue
    if [ -z "$(dock ps -aq --filter "ancestor=$image" 2> /dev/null)" ]; then
      runq "${docker_cmd[@]}" rmi "$image" 2> /dev/null || true
    else
      note "kept $image: another container uses it"
    fi
  done
fi
if $keep; then
  note "kept /opt/workspace and /opt/workspace-local (their settings)"
else
  remove /opt/workspace /opt/workspace-local
fi

# --- 3. The apps -------------------------------------------------------------------------------
say "Removing the apps"
packages=()
for package in workspace-app workspace-calendar; do
  installed "$package" && packages+=("$package")
done
if [ ${#packages[@]} -gt 0 ]; then
  run sudo apt-get purge -y "${packages[@]}"
else
  note "no .deb installed"
fi
if command -v snap > /dev/null 2>&1; then
  for name in workspace-app workspace-calendar; do
    snap list "$name" > /dev/null 2>&1 && run sudo snap remove --purge "$name"
  done
fi
if command -v flatpak > /dev/null 2>&1; then
  for id in io.github.ariehant.workspace io.github.ariehant.workspace-calendar; do
    if flatpak info "$id" > /dev/null 2>&1; then
      run flatpak uninstall -y --delete-data "$id" || run sudo flatpak uninstall -y --delete-data "$id"
    fi
  done
fi
for folder in "$home/Applications" "$home/Downloads" "$home/Desktop" "$home/.local/bin"; do
  [ -d "$folder" ] || continue
  while IFS= read -r -d '' file; do remove "$file"; done < <(
    find "$folder" -maxdepth 1 -type f \( -name 'Workspace-*.AppImage' -o -name 'Workspace-Calendar-*.AppImage' \) -print0
  )
done

say "Removing the apt repository, the AppArmor profile, launchers and start at login"
remove /etc/apt/sources.list.d/workspace.list /usr/share/keyrings/workspace-archive-keyring.gpg
if [ -e /etc/apparmor.d/workspace-appimage ]; then
  if command -v apparmor_parser > /dev/null 2>&1; then
    run sudo apparmor_parser -R /etc/apparmor.d/workspace-appimage 2> /dev/null || true
  fi
  remove /etc/apparmor.d/workspace-appimage
fi
remove "$config_home/autostart/workspace-app.desktop" "$config_home/autostart/workspace-calendar.desktop"
for file in "$data_home"/applications/appimagekit*[Ww]orkspace*.desktop \
  "$data_home"/applications/workspace-app*.desktop \
  "$data_home"/applications/workspace-calendar*.desktop \
  "$cache_home"/workspace*-updater "$cache_home"/@workspace*-updater; do
  remove "$file"
done

# --- 4. Your data ------------------------------------------------------------------------------
if $keep; then
  say "Keeping your data (--keep-data)"
  note "$data_home/workspace-app, $data_home/workspace-hub,"
  note "$config_home/Workspace Calendar (calendars), and the server volumes above"
  # Chromium's caches only: nothing of yours.
  remove "$config_home/Workspace"
else
  say "Deleting your data"
  remove "$data_home/workspace-app" "$data_home/workspace-hub" \
    "$config_home/Workspace" "$config_home/Workspace Calendar"
  # The apps' keys in the system keyring (they sealed your sign-ins with them).
  if command -v secret-tool > /dev/null 2>&1; then
    for app in Workspace "Workspace Calendar" workspace-app workspace-calendar; do
      if $dry; then
        note "would clear the keyring's \"$app\" keys"
      elif [ "$(id -u)" -ne 0 ]; then
        secret-tool clear application "$app" 2> /dev/null || true
      fi
    done
  fi
fi

# --- 5. Docker itself (only when asked) --------------------------------------------------------
if $docker_too; then
  say "Removing Docker"
  docker_packages=()
  for package in docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin \
    docker-ce-rootless-extras docker.io docker-compose-v2 docker-buildx containerd runc; do
    installed "$package" && docker_packages+=("$package")
  done
  if [ ${#docker_packages[@]} -gt 0 ]; then
    run sudo apt-get purge -y "${docker_packages[@]}"
  else
    note "no Docker packages installed"
  fi
  remove /var/lib/docker /var/lib/containerd /etc/apt/sources.list.d/docker.list \
    /etc/apt/keyrings/docker.asc /etc/apt/keyrings/docker.gpg
fi

if ! $dry && command -v apt-get > /dev/null 2>&1; then
  sudo apt-get autoremove -y > /dev/null 2>&1 || true
fi

echo
if $dry; then
  echo "Dry run done: nothing was changed. Run it without --dry-run to remove all of the above."
else
  echo "Done: Workspace is removed from this computer."
fi
echo "Not touched: a server on a VPS (run this script there too) and the Workspace entry in an"
echo "AI app's settings, if you added one with Connect AI (remove it there)."
