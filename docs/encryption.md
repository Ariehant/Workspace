# Encrypted teamspaces

An **encrypted teamspace** keeps its pages and attachments sealed on its members' devices. The
server stores what it can't read: it checks who sealed each change and who may hold which key,
and passes the sealed bytes on. Everything else about the teamspace (its name, members, roles)
is as usual.

![The New teamspace dialog with End-to-end encrypted ticked](images/encrypted-new-teamspace.png)

## Turning it on

It's off by default while it's new. On your server, set

```sh
E2E_TEAMSPACES=on
```

in `infra/.env` (or the server's environment) and restart it. **New teamspace** then shows an
**End-to-end encrypted** switch, in the desktop app (through its local hub) and in the web app.
A teamspace made encrypted stays encrypted; turning the setting off again only stops new ones.

## What doesn't work in one

The server can't read these pages, so what needs it to is not available there. The dialog lists
it before you choose:

- Search from the server (each device searches what it holds)
- AI apps and the MCP connection
- Automations, forms, publishing and share links
- Row and field permissions
- Version history on the server
- Moving pages in or out (duplicate them instead)

Exports from the server leave these pages out.

## Devices and keys

Each device has its own keys: a computer's local hub, and each browser you use the web app in.
A teamspace has a key of its own, and a new one each time someone leaves it (below).

- **You make the teamspace:** your device makes its first key.
- **You're given access, or sign in on a new device:** a teammate's device that has the key
  hands it to yours when it's next online (the server tells it you're waiting). Until then the
  sidebar says **Waiting for a teammate's device to share this teamspace's key**, and the pages
  open empty; what you write waits and goes as soon as the key comes.
- **Someone leaves, or a device is revoked:** the server drops their copies of the key and asks
  a full member's device to make a new one. What's written from then on is sealed under it, so a
  device that kept the old key can't read it.

Keys are handed over sealed to the receiving device (HPKE) and signed by the device that made
them: the server can't read them, nor swap in its own.

### Settings → Security

![Settings → Security, listing a device with its safety code](images/encrypted-security.png)

Lists your devices, each with a **safety code**. The same device shows the same code wherever
you look; if a code you don't recognise appears, **Revoke** that device. Its teamspaces then
get new keys.

## Attachments

A file shown on a page of an encrypted teamspace goes to the server sealed, in 64 KiB pieces,
with its name and type inside. Its id there is a keyed hash, so the server can't tell which file
it is or match it with copies elsewhere. A device that fetches it checks it against the file's
own hash before keeping it.

## Where things are kept

| Where             | What's kept                                                                                      |
| ----------------- | ------------------------------------------------------------------------------------------------ |
| The server        | Sealed changes and files, who holds which key (sealed to each device), devices' public keys      |
| Desktop app       | The device's secret in the system keyring; the local hub holds teamspace keys in memory only     |
| Local hub's copy  | Pages and attachments readable, as for every teamspace (this computer is one of your devices)    |
| Web app (browser) | The device's secret in the site's storage, encrypted by a browser key that can't be exported     |
| Browser's offline | Nothing from encrypted teamspaces: their pages stay in memory, so they need the server to open   |
| Phone apps        | As the web app: the device's secret in the app's own storage, under a key that can't be exported |

Signing out (or switching server) forgets the device. Signing in again makes a new one, which a
teammate's device hands the keys to.

## Limits for now

- **No recovery key yet.** If every device that holds a teamspace's key is gone, its pages can't
  be read by anyone. Keep the teamspace on more than one device or person. A recovery key
  (printed once, restoring your keys on a new device) is planned.
- Older apps (before this version) don't show encrypted teamspaces at all.
- The desktop app needs its local hub for them (`WORKSPACE_HUB=off` hides them).
- The server can't merge a page's sealed changes, and members' apps don't merge them yet either,
  so a page edited a lot keeps more rows on the server than a plain one.

## How it works

The cryptography (XChaCha20-Poly1305, HPKE, Ed25519, keyed BLAKE3) is in the Rust secure core,
`native/`: the desktop and hub use it as a Node addon, the web app as WebAssembly fetched only
once you have an encrypted teamspace. [The end-to-end design](native/e2e-design.md) has the
formats, and [the threat model](native/threat-model.md) what this protects against and what it
doesn't.
