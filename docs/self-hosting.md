# Self-hosting the server

The server adds sync between devices, teams and sharing, the web app, publishing, integrations,
automations that run around the clock, and the Notion-compatible API. It runs in Docker: the
server (a prebuilt image, `ghcr.io/ariehant/workspace-server`), Postgres 16, and on a domain
Caddy for automatic HTTPS, with attachments on a volume or in S3.

**Contents:** [Start it](#start-it) · [Settings](#settings) · [Accounts and invites](#accounts-and-invites) ·
[Single sign-on](#single-sign-on) · [Email](#email) · [Attachments in S3](#attachments-in-s3) ·
[Webhooks](#webhooks) · [The admin CLI](#the-admin-cli) · [Backups](#backups) ·
[Upgrades](#upgrades) · [Running under systemd](#running-under-systemd) ·
[Clients](#clients)

## Start it

Pick one. Each makes its own random passwords and keys, and the first account you create
becomes the server's admin.

### On this computer, from the desktop app

Open **Sync** in the sidebar and choose **Set up a server on this computer**. Workspace checks
for Docker, downloads the server, starts it, and waits until it answers; then you create your
admin account and upload this workspace.

![Setting up a server on this computer](images/local-server-setup.png)

- **Linux:** if Docker is missing or stopped, Workspace installs or starts it after asking for
  your password.
- **Windows:** install [Docker Desktop](https://www.docker.com/products/docker-desktop/) and
  open it once first; the dialog says so if it isn't there.
- **Mac:** install [Docker Desktop for Mac](https://www.docker.com/products/docker-desktop/);
  Workspace opens it when it isn't running, and the dialog says so if it isn't there.

The server is at `http://localhost:3000` (the next free port if that one is taken), for this
computer only: the desktop apps, and the web app in your browser here. It starts again with the
computer (unless you turn that off, below). Its settings are in the app's data folder, under
`server/` (`.env`), with `backup.sh` and `restore.sh` beside them. To reach it from your other
devices, give it a domain (below), or let teammates in over [SSH](#teammates-over-ssh).

#### Start, stop and restart it

Once it's set up, **Sync** shows a card for it at the top:

- Its status: **Running**, **Starting…**, **Stopped**, or **Not answering** (up for 3 minutes
  but not answering, with the last lines of its log).
- **Start**, **Stop** and **Restart**. Stopping the server doesn't stop syncing: the app waits
  for it and syncs when it's back. Your pages stay on this computer meanwhile.
- If your account can't use Docker (the setup asked for your password), each of these asks for
  your password too.

**Start and stop by itself** (in the same card):

![The server card: its status, Stop and Restart, and when it starts and stops by itself](images/local-server-card.png)

| Setting                          | What it does                                                                                                                              |
| -------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| **Start with the computer** (on) | Docker starts it when the computer starts. Off: it stays stopped until you, or a rule, start it.                                          |
| **Start when Workspace opens**   | Starts it when the app starts.                                                                                                            |
| **Stop when Workspace quits**    | Stops it when you quit the app (closing its windows to the tray isn't quitting).                                                          |
| **Only at these times**          | On during the hours you pick, on the days you pick (a window past midnight belongs to its first day; the same from and to means all day). |

The schedule is checked every minute while Workspace runs (in the tray too) and when the
computer wakes, so turn on **Start Workspace when you sign in** (Settings → This computer) if
you use one. When you start or stop it yourself, that holds until the schedule's next change.
The tray menu shows the status too, with **Start Server** or **Stop Server**.

The same from a terminal, for the folder the app uses (or the one you gave `--dir`):

```sh
bash infra/install.sh --local --dir ~/.config/Workspace/server --action stop
```

`--action` is `start`, `stop`, `restart`, `status` (the containers, as JSON) or `apply` (start
with the current `.env`). `RESTART_POLICY` in `.env` is `unless-stopped` (with the computer) or
`no`.

### On a server with a domain, with one command

On a Linux machine (Ubuntu, Debian and others) whose domain's DNS points at it, with ports 80
and 443 open:

```sh
curl -fsSL https://raw.githubusercontent.com/Ariehant/Workspace/main/infra/install.sh \
  | sudo bash -s -- --domain notes.example.com
```

[`install.sh`](../infra/install.sh) installs Docker if it's missing, writes `/opt/workspace/.env`
with new secrets, downloads the server and starts it with Caddy, which gets a certificate from
Let's Encrypt. Then open `https://notes.example.com` and create your account. `--local` instead
of `--domain` sets up the same thing as the desktop app does, at `http://localhost:3000`
(`--port` to change it); `--help` lists the rest.

#### Start, stop and restart it from the desktop app

In the desktop app, Settings → Sync → **Servers**, **Control its machine over SSH…** under this
server gives it a status and **Start**, **Stop** and **Restart**, as for a server on the
desktop's own computer. It needs:

- the machine's SSH address, port and user, and that user's password once (the app installs its
  own key in `~/.ssh/authorized_keys` and forgets the password) or a key file;
- that user able to run Docker: `sudo usermod -aG docker <user>`, or passwordless `sudo`.

The app checks the machine's host key against the fingerprint you confirmed and runs only
`docker compose -p workspace ps | start | stop | restart | logs` there. See
[the desktop guide](desktop.md#several-servers).

### By hand

With Docker and the Compose plugin:

```sh
git clone https://github.com/Ariehant/Workspace.git
cd Workspace/infra
cp .env.example .env     # set DOMAIN and POSTGRES_PASSWORD
docker compose up -d     # downloads the server image
```

To build the server image from the repository instead, add the build file:
`docker compose -f docker-compose.yml -f docker-compose.build.yml up -d --build`.

Caddy gets a certificate from Let's Encrypt for `DOMAIN` (or uses its own local CA for
`localhost`), and redirects plain HTTP to HTTPS.

### Check that it's up

```sh
curl https://<DOMAIN>/api/ready      # {"ok":true,"checks":{"database":"ok","files":"ok"}}
```

## Settings

Set these in `infra/.env` ([`.env.example`](../infra/.env.example) has them all, with
comments):

| Variable                                         | What it does                                                                                           |
| ------------------------------------------------ | ------------------------------------------------------------------------------------------------------ |
| `DOMAIN`                                         | The address people reach the server at                                                                 |
| `POSTGRES_PASSWORD`                              | The database password (use a long random value)                                                        |
| `SERVER_IMAGE`                                   | The server image (default `ghcr.io/ariehant/workspace-server:latest`; a version such as `:1.0.0`)      |
| `SIGNUP`                                         | Who can create accounts: `open`, `invite` (default) or `disabled`                                      |
| `FORMATS_REGION`                                 | Dates and numbers on published pages and forms, e.g. `GB` (default `US`)                               |
| `OIDC_*`                                         | Single sign-on providers (see [below](#single-sign-on))                                                |
| `SMTP_URL`, `SMTP_FROM`                          | Email for invites and notification digests (see [below](#email))                                       |
| `S3_*`                                           | Attachments in S3 (see [below](#attachments-in-s3))                                                    |
| `WEBHOOK_ALLOW_PRIVATE`, `WEBHOOK_ALLOW_HTTP`    | Let webhooks reach private addresses or plain HTTP (see [below](#webhooks))                            |
| `PLUGIN_ALLOW_PRIVATE`, `PLUGIN_ALLOW_HTTP`      | Let integrations reach MCP servers on private addresses or plain HTTP (see [below](#integrations))     |
| `SECRETS_KEY`                                    | Seals integrations' tokens and sign-ins (at least 32 characters; see [below](#integrations))           |
| `BUILTIN_OAUTH_*`, `BUILTIN_OAUTH`               | Your own built-in sign-in apps for GitHub, Google, Microsoft, or `off` (see [below](#integrations))    |
| `HOST`                                           | The address the server listens on (default `127.0.0.1`; the image sets `0.0.0.0` in its container)     |
| `SOURCE_URL`                                     | Where your server's source is, if you changed it (About links there; AGPL)                             |
| `UNSPLASH_ACCESS_KEY`                            | An Unsplash tab in the cover picker (searches go through the server)                                   |
| `TRUST_PROXY`                                    | The reverse proxies trusted to say the client's address (see [below](#behind-a-reverse-proxy))         |
| `MAX_FILE_MB`                                    | The largest attachment (default 512)                                                                   |
| `LOG_LEVEL`                                      | `info` (default), or `trace`, `debug`, `warn`, `error`, `fatal`, `silent`                              |
| `SSH_PORT`, `SSH_PUBLIC_HOST`, `SSH_PUBLIC_PORT` | The SSH gateway for teammates, and the address they use (see [below](#teammates-over-ssh))             |
| `E2E_TEAMSPACES`                                 | `on` lets people make end-to-end encrypted teamspaces (default `off`; see [encryption](encryption.md)) |

## Behind a reverse proxy

Rate limits (sign-in, invites, share links, forms) count requests per client address. Behind a
proxy, the server learns that address from `X-Forwarded-For`, and believes it only from the
proxies in `TRUST_PROXY`; from anyone else the header is ignored, so a client can't make up
addresses to get round the limits.

- **Default (`loopback`):** a proxy on the same machine, such as nginx or Caddy in front of
  `workspace.service`.
- **The compose setup** sets `uniquelocal`: Caddy reaches the server over the compose network,
  and the server's port isn't published. Don't publish port 3000 while that's set.
- **Elsewhere:** list your proxy's addresses or ranges (`TRUST_PROXY=10.1.0.0/16,10.2.0.4`), or
  give a number of hops when there's a fixed chain of proxies (a load balancer, then Caddy: `2`).
  Make sure the outermost proxy replaces any `X-Forwarded-For` it receives from clients (Caddy
  does by default).
- `TRUST_PROXY=false` trusts nobody: every request counts as the proxy's address.

The limits are kept in memory, per server process: a restart resets them, and with several
servers behind a load balancer each counts on its own. Password sign-ins also lock an account
for 15 minutes after 10 failures, whatever addresses they came from.

## Accounts and invites

After the first account, `SIGNUP` decides who can join. On an invite-only server, people sign up
through an invite: a workspace's owners and admins invite people from **Members → Invite**, and
server admins can make one from the [admin CLI](#the-admin-cli). Roles in a workspace are owner,
admin, member and guest; pages and teamspaces are shared on top of that.

## Teammates over SSH

Teammates can reach a server that has no domain or HTTPS, such as one on your own computer at
home, through the SSH gateway built into the server. It's encrypted, works from anywhere, and
needs no service in between. Teammates use the desktop app (a browser can't do SSH).

**On the server on your computer:** Settings → Sync → the server's card → **Teammates over
SSH**. Turn it on, and give the address teammates use: your public IP, or a dynamic DNS name if
it changes. Then either:

- tick **Ask the router to forward the port (UPnP)**: Workspace asks your router to forward the
  port to this computer, renews that every half hour while the app runs (in the tray too), and
  fills in the router's public address if you left the address empty; or
- forward the port on your router by hand: **Forward the port by hand** under the card says
  which port goes to which address.

![Teammates over SSH on the server's card](images/teammates-ssh.png)

If the router's outside address is shared by your internet provider (carrier-grade NAT,
`100.64.0.0/10`) or private (another router in front of yours), the internet can't reach it and
Workspace says so: ask your provider for a public IP, forward the port on the other router too,
or use a VPS of your own as a [relay](#through-your-own-vps). A router only keeps a UPnP mapping while the app renews it;
forward the port by hand if the server should be reachable when the app isn't running.

**On a server set up with `install.sh` or by hand:** copy
[`docker-compose.ssh.yml`](../infra/docker-compose.ssh.yml) next to `docker-compose.yml`
(`install.sh` adds it to its compose commands when it's there), set `SSH_PUBLIC_HOST` (and
`SSH_LISTEN_PORT`, `SSH_PUBLIC_PORT` if not 2222) in `.env`, open the port, and start it again.
Without Docker, set `SSH_PORT` for the server process.

| Variable            | What it does                                                                                |
| ------------------- | ------------------------------------------------------------------------------------------- |
| `SSH_PORT`          | Where the gateway listens (off when empty; the compose file sets 2222 inside the container) |
| `SSH_LISTEN_PORT`   | The port published on the machine (compose; default 2222)                                   |
| `SSH_HOST`          | The address the gateway listens on (default `0.0.0.0`; `127.0.0.1` for a relay only)        |
| `SSH_PUBLIC_HOST`   | The address teammates connect to, put in invite codes                                       |
| `SSH_PUBLIC_PORT`   | The port they connect to, if the router forwards another one (default the published port)   |
| `SSH_HOST_KEY_FILE` | The gateway's host key (default `.ssh-host-key` in the attachments folder; needed with S3)  |
| `SSH_GATEWAY`       | `go` (sshgate, the default in the Docker image) or `js` (the older gateway in the server)   |
| `SSHGATE_BIN`       | Where sshgate is (default `/usr/local/bin/sshgate`, where the image puts it)                |

**Which gateway:** the Docker image runs the gateway as its own small program, `sshgate`
(written in Go, [native/go/sshgate](../native/go/sshgate)), beside the server. It does exactly
what the older gateway in the server process did, and uses the same host key, so invite codes
made before still work. `SSH_GATEWAY=js` switches back to the older one for now; it will be
removed in the next release. Without Docker, sshgate is used when it's at `SSHGATE_BIN`
(`cd native/go/sshgate && go build -o /usr/local/bin/sshgate ./cmd/sshgate`), and the older
gateway otherwise.

**Inviting:** with the gateway on and an address set, **Members → Invite** shows an invite code
under each invite link. Send the code to the teammate (privately: it works once, like the link).
In the desktop app they choose **Sync → Join with an invite code** ([desktop](desktop.md#teammates-over-ssh)). The code
carries the workspace's name and its owner's, so the teammate's app lists the server as, say,
"Lab · Ada's workspace" under **Team shared connections & workspaces**.

What the gateway allows is in [security](security.md#teammates-over-ssh): only forwarding to
the server itself, for a person's registered key or, once, an unused invite.

### Through your own VPS

When teammates can't reach your computer at all (carrier-grade NAT, no way to open a port), a
VPS of yours can pass the connection along. The server keeps an SSH connection **out** to the VPS
with a reverse forward on the VPS's loopback, so nothing needs to be open at home. Teammates
connect to the VPS, go through that forward, and run their own SSH session to the server's
gateway inside it. The VPS only passes encrypted bytes: it can't read pages or sign anyone in.

You need a VPS with OpenSSH 7.8 or later (any current Linux), and an account on it you can sign
in to with a password or a key. Nothing gets installed there.

**On the server on your computer:** Settings → Sync → the server's card → **Through your own
VPS** → **Use a VPS…**:

1. Give the VPS's address, SSH port and user, and choose **Connect**.
2. Check the host key it shows against the VPS's own (on the VPS:
   `ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub`). Invite codes carry it, and teammates'
   apps refuse a VPS with another key.
3. Give that account's password (used once, not kept) or a key file on this computer, and choose
   **Set up the relay**.

![Setting up the relay with the VPS's login](images/teammates-relay-setup.png)

Workspace adds two new keys to that account's `~/.ssh/authorized_keys`, each tagged
`workspace-relay-<id>` and restricted to one port on the VPS's loopback (see
[security](security.md#through-your-own-vps)), tries them both, and gives them to the server.
The card then says whether the server is connected through it. Invite codes from **Members**
go through the relay from then on; with **Teammates over SSH** left off, the gateway's port isn't
published at all.

![Through your own VPS on the server's card](images/teammates-relay.png)

**Stop using it** takes the relay off the server, and shows the command that takes its two keys
off the VPS (this computer doesn't keep the VPS login):

```sh
sed -i '/workspace-relay-<id>/d' ~/.ssh/authorized_keys
```

Invite codes sent before then stop working; send new ones. Setting it up again on the same VPS
replaces the earlier keys there.

**On a server set up with `install.sh` or by hand:** make two keys and pick a free port `R` on
the VPS (say 41000):

```sh
ssh-keygen -t ed25519 -N '' -C workspace-relay-1 -f relay
ssh-keygen -t ed25519 -N '' -C workspace-relay-1-join -f join
```

On the VPS, add them to the account's `~/.ssh/authorized_keys`:

```text
restrict,port-forwarding,command="/bin/false",permitlisten="127.0.0.1:41000",permitopen="127.0.0.1:41000" <relay.pub>
restrict,port-forwarding,command="/bin/false",permitopen="127.0.0.1:41000",permitlisten="127.0.0.1:1" <join.pub>
```

Then set these in the server's `.env` (the keys as the base64 between the `BEGIN` and `END`
lines of the private key files, joined into one line), add `docker-compose.ssh.yml` as above, and
start it again:

| Variable                | What it does                                                                 |
| ----------------------- | ---------------------------------------------------------------------------- |
| `SSH_RELAY_HOST`        | The VPS (needs `SSH_PORT`)                                                   |
| `SSH_RELAY_PORT`        | Its SSH port (default 22)                                                    |
| `SSH_RELAY_USER`        | The account the keys are in                                                  |
| `SSH_RELAY_FINGERPRINT` | Its host key, `SHA256:…` as `ssh-keygen -lf` prints it                       |
| `SSH_RELAY_REMOTE_PORT` | `R`, the port on the VPS's loopback the server listens on                    |
| `SSH_RELAY_KEY`         | The server's key (`relay`)                                                   |
| `SSH_RELAY_JOIN_KEY`    | Teammates' key (`join`), put in invite codes                                 |
| `SSH_BIND`              | `127.0.0.1` to keep the gateway's port off the network (only the relay used) |

The server's log and `GET /api/ssh/info` (admins) say whether the relay is connected; it
reconnects by itself, waiting up to a minute between tries.

## Single sign-on

Any OpenID Connect provider works (GitLab, Google, Keycloak, Authentik…). For each provider,
register `https://<DOMAIN>/api/auth/oidc/<id>/callback` as a redirect URI, then:

```sh
OIDC_PROVIDERS=gitlab
OIDC_GITLAB_ISSUER=https://gitlab.com
OIDC_GITLAB_CLIENT_ID=...
OIDC_GITLAB_CLIENT_SECRET=...
OIDC_GITLAB_NAME=GitLab
```

Several providers are separated by commas in `OIDC_PROVIDERS`, each with its own `OIDC_<ID>_*`
settings. Accounts are matched by verified email address.

## Email

With `SMTP_URL` and `SMTP_FROM` set, the server emails invites, and sends people digests of
inbox items they haven't seen: after a mention (once it's been unread for 10 minutes), or once
a day, as each person chooses in **Your profile**. Every digest has a one-click unsubscribe
link. Without SMTP, invite links are shown to copy and send, and nobody gets digests.

```sh
SMTP_URL=smtps://user:password@smtp.example.com:465
SMTP_FROM=Workspace <notes@example.com>
```

## Attachments in S3

By default attachments are on a Docker volume. To keep them in S3 (AWS, MinIO, SeaweedFS…), add
the S3 file to the stack and set the bucket and keys, and `SECRETS_KEY` (see
[Integrations](#integrations)):

```sh
docker compose -f docker-compose.yml -f docker-compose.s3.yml up -d
```

`docker-compose.s3.yml` starts a SeaweedFS S3 server; point `S3_ENDPOINT` at your own S3 instead
and drop that service if you have one.

Who may download an attachment: someone who may read a page (or database, or comment) that shows
it, or who uploaded it. Being a member of the workspace isn't enough. See
[Security](security.md#attachments).

## Webhooks

Automations, buttons and integrations can send webhooks. By default they only go to public
`https://` addresses: private, loopback and link-local addresses (cloud metadata services among
them) are refused after DNS resolution, and redirects aren't followed. To reach a service on
your own network, set `WEBHOOK_ALLOW_PRIVATE=true` (and `WEBHOOK_ALLOW_HTTP=true` for plain
HTTP).

## Integrations

Integrations (other apps' MCP servers: see the [integrations guide](integrations.md)) follow the
same network rules as webhooks. The server must reach the apps you turn on (`mcp.linear.app`,
`mcp.notion.com`, `mcp.slack.com`, `api.githubcopilot.com`…). For an MCP server on your own
network, set `PLUGIN_ALLOW_PRIVATE=true`, and `PLUGIN_ALLOW_HTTP=true` for plain HTTP. Mail
(Gmail and Outlook in the Inbox) needs `oauth2.googleapis.com`, `gmail.googleapis.com`,
`login.microsoftonline.com` and `graph.microsoft.com`.

The tokens and OAuth clients integrations sign in with are always sealed. Set `SECRETS_KEY` to
choose the key:

```sh
echo "SECRETS_KEY=$(openssl rand -base64 32)" >> infra/.env
```

Without it, the server makes a random key on first start, in `.secrets-key` in its files folder
(mode 0600). With attachments in S3 there's no files folder, so `SECRETS_KEY` is required
(the server won't start without it). Keep whichever key with your backups: without it (or with a different one) people
must connect again. Sign-ins stored in plain text by an older server are sealed when it starts.

**Sign in with browser.** GitHub, Google Drive, Gmail and Outlook sign in with Workspace's own
OAuth apps, built into the release image: nothing to register. They come back to
`http://127.0.0.1:<port>/callback`, so they work from the desktop app with any server, and from
the web app when the server is on the same computer. To use your own desktop-type apps instead,
set `BUILTIN_OAUTH_GITHUB_CLIENT_ID` and `BUILTIN_OAUTH_GITHUB_CLIENT_SECRET` (and the same for
`GOOGLE` and `MICROSOFT`); `BUILTIN_OAUTH=off` turns the built-in sign-in off. How to register
them: [OAuth apps](oauth-apps.md). The Microsoft 365 apps (OneDrive, SharePoint, Teams, Outlook
Calendar, To Do, OneNote) sign in only this way, so without a Microsoft client they can't be
turned on; with your own, give it [their permissions](integrations.md#microsoft-365). The Google
Workspace apps need their MCP services turned on in your Google client's project
([details](integrations.md#for-self-hosters)).

Your own OAuth clients (Settings → Integrations → an app's settings → **Bring your own OAuth
app**) come back to `https://<DOMAIN>/api/plugins/oauth/callback`, so `DOMAIN` must be the
address people use. Slack always needs one, and Google if you'd rather use your own:

- **Slack:** at api.slack.com/apps, create an app, add the address under _OAuth & Permissions_ →
  _Redirect URLs_, and paste its client ID and secret in Settings → Integrations → Slack's
  settings.
- **Google Drive:** in Google Cloud → APIs & Services → Credentials, create an OAuth client ID
  (a web application) with the address as an authorized redirect URI, and paste its ID and
  secret the same way.

Other apps in the directory register themselves when someone first connects.

The server listens on `127.0.0.1` by default. Inside the Docker image it listens on `0.0.0.0`
(only the container's own network), and the compose files publish it on `127.0.0.1` for Caddy.
Run it with another `HOST` outside a container only behind a firewall: it logs a warning.

## The admin CLI

```sh
docker compose exec server workspace-admin <command>
```

| Command                                | What it does                                            |
| -------------------------------------- | ------------------------------------------------------- |
| `create-user <email> [name] [--admin]` | Create an account; prints its generated password        |
| `reset-password <email>`               | Set a new generated password and sign out everywhere    |
| `create-invite [email] [--days N]`     | Print an invite code (for anyone, or only that email)   |
| `list-users`                           | List accounts                                           |
| `disable-user <email>`, `enable-user`  | Disable an account (and sign it out), or re-enable it   |
| `make-admin <email>`                   | Make an account a server admin                          |
| `list-workspaces`                      | List workspaces with their members and sizes            |
| `reindex [workspace id]`               | Rebuild the search index                                |
| `compact [threshold]`                  | Merge long update logs (the server also does it hourly) |
| `migrate`                              | Apply database migrations                               |
| `schema-version`                       | The newest schema this server knows (for restores)      |

## Backups

[`backup.sh`](../infra/backup.sh) dumps the database and copies the attachments into one
archive, encrypted to a public key, that only the user running it can read (the folder `700`,
the file `600`). It won't write an unencrypted backup. Give it a key in `infra/.env`:

- **age** (recommended; `apt install age`): make a key pair where you'll restore, not on the
  server (`age-keygen -o backup-key.txt`), and set `BACKUP_AGE_RECIPIENT` to its public key
  (`age1...`, printed by `age-keygen -y backup-key.txt`).
- **GnuPG:** import your public key on the server and set `BACKUP_GPG_RECIPIENT` to its id.

Only the public key is on the server, so backups taken from it can't be read without the key you
keep elsewhere (keep a copy of it safe: without it, the backups are lost too).

```sh
cd infra
./backup.sh /var/backups/workspace    # workspace-<date>.tar.age
```

With attachments in S3, back up the bucket with your provider's tools instead.

### Restore

[`restore.sh`](../infra/restore.sh) puts a backup back: everything on the server is replaced
with what was in the backup. Run it where the private key is, from `infra/` with the stack
running:

```sh
./restore.sh /var/backups/workspace/workspace-<date>.tar.age --identity backup-key.txt
```

It decrypts into a private temporary folder (removed when it ends), refuses a backup from a newer
server than this one (update first), asks you to type `restore`, then stops the server, restores
the database and the attachments, and starts the server again, which applies any newer
migrations. A GnuPG backup (`.tar.gpg`) uses the key in your keyring. With attachments in S3, only
the database is restored: restore the bucket with your provider's tools.

**Practise it.** A backup you've never restored is a guess. Every month or so, restore the latest
backup on a spare machine (a VM with the same `docker-compose.yml`) and sign in. CI does the same
on every change: [`scripts/restore-drill.sh`](../scripts/restore-drill.sh) seeds a server, backs it
up, wipes it, restores it and checks that the account, a page and an attachment are back.

`/api/ready` answers anyone, so a failed check says only which (`"database":"failed"`); the
reason is in the server's log.

## Upgrades

Download the new image and restart. The server applies database migrations when it starts:

```sh
cd /opt/workspace          # or infra/, or the desktop's server/ folder
docker compose pull && docker compose up -d
```

Running `install.sh` again does the same and keeps your settings. Built from the repository:
`git pull`, then the build command from [By hand](#by-hand).

Back up first: migrations only go forward.

Servers before `TRUST_PROXY` believed `X-Forwarded-For` from anyone. The compose setup needs no
change; a server you run behind your own proxy on another machine should set `TRUST_PROXY` to
that proxy's address, or every client counts as the proxy and they share one rate limit.

Migration 22 (which attachments each page shows) has the server index every workspace again when
it starts. Search works meanwhile; an attachment that isn't indexed yet is indexed when someone
asks for it, so the first download in a large workspace can take a moment.

The desktop apps and the server speak one sync protocol version. When it changes (version 8
adds _signal_ connections: presence, the online check and notifications, without pages), update
the server and the apps together; an app on another version is told to update and doesn't sync.

Desktops sync pages with the server when their person asks (**Sync now**), through the local hub
on their computer; between syncs each keeps one signal connection open, for presence and
notifications. So the server sees a burst of updates per sync rather than a steady stream.

## Uninstall

The [uninstaller](uninstall.md) removes a server set up with `install.sh` (its containers, its
volumes, so its database and attachments too, its image and `/opt/workspace`) along with the
desktop apps, if they're here. Back up first; `--keep-data` keeps the volumes and settings.

```sh
curl -fsSL https://raw.githubusercontent.com/Ariehant/Workspace/main/infra/uninstall.sh | bash
```

## Running under systemd

The containers start again at boot on their own (Docker's restart policy). To have systemd
start and stop the stack instead, [`workspace.service`](../infra/workspace.service) runs it from
`/opt/workspace`:

```sh
sudo cp -r infra /opt/workspace
sudo cp infra/workspace.service /etc/systemd/system/
sudo systemctl enable --now workspace
```

## Clients

- **In a browser:** open `https://<DOMAIN>`. The web app is the same UI. It keeps the pages you
  open, with edits not yet sent, so it keeps working while the server is away. Exports are made
  by the server (PDFs by the browser's print); import and backups are desktop features. On a
  phone's browser it has a phone layout.
- **Phone apps** (Android and iOS): enter `https://<DOMAIN>` when the app asks for your server
  (see the [phone guide](mobile.md)). They sign in with a token, not a cookie. The server answers
  CORS only for the apps' own origins (`https://localhost`, `capacitor://localhost`); you don't
  configure anything for them. A plain `http://` address is allowed only on your own network.
- **The web clipper** (Chrome, Firefox): signs in at `https://<DOMAIN>` with OAuth and can only
  list databases and add rows ([clipper guide](clipper.md)).
- **On a desktop:** open **Sync** in the sidebar and enter `https://<DOMAIN>` (see the
  [desktop guide](desktop.md#sync)). The desktop and the calendar refuse a plain `http://`
  address unless the server is on the same computer (`localhost`, `127.0.0.1`), so a test
  server on another machine needs HTTPS too.
- **Integrations:** see the [API guide](api.md).
- **AI apps** (ChatGPT, Claude, Gemini, Grok and others): they connect at `https://<DOMAIN>/mcp`
  and sign in like you do; see [AI agents](agents.md). Cloud apps need the server on https at a
  public address.
