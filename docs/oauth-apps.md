# Workspace's own OAuth apps (for the maintainers and self-hosters)

**Sign in with browser** in Settings → Integrations uses OAuth apps of Workspace's own for
GitHub, Google (Drive and Gmail) and Microsoft (Outlook), so nobody pastes a client ID, secret
or token. This page is the one-time setup of those apps, and how a self-hoster uses their own.

They're **desktop (installed) apps**: the browser comes back to
`http://127.0.0.1:<any port>/callback` on the computer that started the sign-in, with a fresh
`state` and PKCE ([how it's kept safe](security.md#on-this-computer-localhost)). An installed
app's "secret" isn't secret (it ships in every copy); PKCE and the loopback redirect are what
protect the sign-in.

| Provider  | App type                                          | Scopes                                                                          | Variables                                                              |
| --------- | ------------------------------------------------- | ------------------------------------------------------------------------------- | ---------------------------------------------------------------------- |
| Google    | OAuth client ID, **Desktop app**                  | `openid`, `email`, `drive.readonly`, `gmail.modify`                             | `BUILTIN_OAUTH_GOOGLE_CLIENT_ID`, `BUILTIN_OAUTH_GOOGLE_CLIENT_SECRET` |
| Microsoft | App registration, **Mobile and desktop** (public) | `openid`, `email`, `offline_access`, `User.Read`, `Mail.ReadWrite`, `Mail.Send` | `BUILTIN_OAUTH_MICROSOFT_CLIENT_ID` (no secret)                        |
| GitHub    | OAuth App                                         | `repo`, `read:user`, `user:email`                                               | `BUILTIN_OAUTH_GITHUB_CLIENT_ID`, `BUILTIN_OAUTH_GITHUB_CLIENT_SECRET` |

## 1. Register them

- **Google.** In Google Cloud → APIs & Services: enable the Drive and Gmail APIs; set up the
  OAuth consent screen (app name _Workspace_, the scopes above); then Credentials → Create
  credentials → OAuth client ID → **Desktop app**. Desktop clients accept any loopback port, so
  no redirect address is entered. `drive.readonly` and `gmail.modify` are restricted scopes:
  until Google verifies the app, only its test users can sign in (the same steps as
  [the calendar's client](google-oauth.md)).
- **Microsoft.** In the Microsoft Entra admin center → App registrations → New registration:
  _Accounts in any organizational directory and personal Microsoft accounts_; under
  Authentication add the **Mobile and desktop applications** platform with the redirect URI
  `http://127.0.0.1/callback` (Entra ignores the port of a loopback address), and turn on **Allow public client flows**. Add the delegated Graph
  permissions above. There's no secret.
- **GitHub.** Settings → Developer settings → OAuth Apps → New OAuth App, with the callback URL
  `http://127.0.0.1/callback` (GitHub allows any port on a loopback callback). Generate a client
  secret. To let **Disconnect & revoke** revoke the grant, the secret is needed.

## 2. Build them into the releases

Add them as repository secrets (Settings → Secrets and variables → Actions):

- `BUILTIN_OAUTH_GOOGLE_CLIENT_ID`, `BUILTIN_OAUTH_GOOGLE_CLIENT_SECRET`
- `BUILTIN_OAUTH_MICROSOFT_CLIENT_ID`
- `BUILTIN_OAUTH_GITHUB_CLIENT_ID`, `BUILTIN_OAUTH_GITHUB_CLIENT_SECRET`

The CI and release workflows pass them to the server image build as BuildKit secrets, and the
build bakes them in. Missing ones are left out: those apps then fall back to their own sign-in
or an admin's OAuth client.

## 3. Self-hosters: your own, or none

On the server, the environment overrides what's built in:

```sh
BUILTIN_OAUTH_GITHUB_CLIENT_ID=…
BUILTIN_OAUTH_GITHUB_CLIENT_SECRET=…
# or turn the built-in sign-in off altogether:
BUILTIN_OAUTH=off
```

An admin's own client for an app (Settings → Integrations → its settings → **Bring your own
OAuth app**) always wins over the built-in one, and is the way to sign in from the web app when
the server isn't on the person's computer.
