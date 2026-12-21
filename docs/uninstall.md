# Uninstall from Ubuntu

One command removes all of Workspace from an Ubuntu computer: the Workspace app, Workspace
Calendar, a server on this computer, and everything they keep. Nothing to look up, nothing left
behind.

> **It deletes your workspaces.** Your notes, databases, files and calendars, and the database of
> a server on this computer, go too, and can't be brought back. Back up first (click
> **Workspace** at the top of the sidebar → **Back up**), or keep your data with `--keep-data`
> (below).

## Remove everything

In a terminal, as yourself (not with `sudo`):

```sh
curl -fsSL https://raw.githubusercontent.com/Ariehant/Workspace/main/infra/uninstall.sh | bash
```

It shows what it's about to do and asks you to type `remove`, then asks for your password once.
At the end it says **Done: Workspace is removed from this computer.**

To see what it would remove without changing anything, first run:

```sh
curl -fsSL https://raw.githubusercontent.com/Ariehant/Workspace/main/infra/uninstall.sh | bash -s -- --dry-run
```

From a copy of the repository, `bash infra/uninstall.sh` does the same.

## Options

Add them after `bash -s --`, as in the dry run above.

| Option            | What it does                                                                                                                                                     |
| ----------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `--dry-run`       | Lists what would be removed. Changes nothing                                                                                                                     |
| `--keep-data`     | Removes the apps and the server's containers, but keeps your workspaces, your calendars and the server's database, for a reinstall                               |
| `--remove-docker` | Also removes Docker, with **every** container, image and volume on this computer, not just Workspace's. Use it only if nothing else on this computer uses Docker |
| `--yes`           | Doesn't ask first (for scripts)                                                                                                                                  |

## What it removes

| What                     | Where                                                                                                                                                                                                                                          |
| ------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The apps                 | The `.deb`s (`workspace-app`, `workspace-calendar`, removed with `apt purge`), the Snap and the Flatpak                                                                                                                                        |
| AppImages                | `Workspace-*.AppImage` and `Workspace-Calendar-*.AppImage` in `~/Applications`, `~/Downloads`, `~/Desktop` and `~/.local/bin`                                                                                                                  |
| Running apps             | Workspace, Workspace Calendar and the local hub are quit first                                                                                                                                                                                 |
| Updates and the launcher | The apt repository and its key, update downloads in `~/.cache`, launcher entries, and the AppImage's AppArmor profile                                                                                                                          |
| Start at login           | `~/.config/autostart/workspace-app.desktop` and `workspace-calendar.desktop`                                                                                                                                                                   |
| Your data                | `~/.local/share/workspace-app` (the workspace, its files, the local server's settings), `~/.local/share/workspace-hub`, `~/.config/Workspace` and `~/.config/Workspace Calendar`, and the apps' keys in the system keyring                     |
| The servers              | The Docker containers, volumes (database and attachments) and the server image of the desktop app's server (`workspace-local`) and of one set up with `install.sh` and a domain (`workspace`), and `/opt/workspace` and `/opt/workspace-local` |

The `postgres:16` and `caddy:2` images are removed too, unless another container uses them.
Docker itself stays, unless you add `--remove-docker`.

## What it doesn't touch

- **A server on a VPS** or another computer. Run the same command there (over SSH) to remove it.
- **Copies on other computers**, and the workspaces on a server you only connected to.
- **An AI app's settings:** if you added Workspace to Claude Desktop, Cursor or another app with
  **Connect AI**, remove that entry in the app.
- **Other AppImages and downloads:** only files named as Workspace's are removed.

## On Windows

Uninstall **Workspace** and **Workspace Calendar** from Settings → Apps. Your data stays in
`%APPDATA%\workspace-app`, `%APPDATA%\Workspace`, `%APPDATA%\workspace-hub` and
`%APPDATA%\Workspace Calendar`: delete those folders to remove it too.
