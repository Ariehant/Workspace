/**
 * The VPS relay's two keys in the VPS user's `authorized_keys` (OpenSSH 7.8 or later), each
 * allowed one thing on the VPS's loopback port `remotePort` and nothing else (no shell,
 * commands, terminals, agent or X11; `restrict` turns everything off, then only forwarding comes
 * back, limited to that port):
 *
 * - the gateway's key may only listen there (`permitlisten`), the reverse forward to the server;
 * - the join key (in invite codes) may only open it (`permitopen`).
 *
 * OpenSSH has no "none" for these in `authorized_keys`, and naming one kind of forward leaves the
 * other open, so each key also gets a harmless one: the gateway's key may open only that same
 * port (which leads back to the gateway, where it must sign in like anyone), and the join key
 * may listen only on the VPS's loopback port 1 (a port nothing connects to, and a privileged one
 * a non-root user can't take).
 *
 * Both lines end with `workspace-relay-<id>`, so they can be found and taken out again.
 */
export function relayAuthorizedKeys(options: {
  /** The gateway's public key (`ssh-ed25519 AAAA…`). */
  relayKey: string;
  /** The join key's public key. */
  joinKey: string;
  remotePort: number;
  id: string;
}): [string, string] {
  const { remotePort: port, id } = options;
  const only = 'restrict,port-forwarding,command="/bin/false"';
  const bare = (key: string) => key.trim().split(/\s+/).slice(0, 2).join(' ');
  return [
    `${only},permitlisten="127.0.0.1:${port}",permitopen="127.0.0.1:${port}" ${bare(options.relayKey)} ${relayTag(id)}`,
    `${only},permitopen="127.0.0.1:${port}",permitlisten="127.0.0.1:1" ${bare(options.joinKey)} ${relayTag(id)}-join`,
  ];
}

/** The comment that marks a relay's lines (`sed -i '/workspace-relay-<id>/d'` removes them). */
export const relayTag = (id: string) => `workspace-relay-${id}`;
