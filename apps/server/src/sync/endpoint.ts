/**
 * `GET /api/sync/<workspace id>` (WebSocket): the sync endpoint. Authentication happens on
 * the upgrade; the protocol itself lives in `@workspace/sync`.
 *
 * Refusals complete the upgrade and then close with an application code (4401 sign in
 * again, 4403 no access), since browsers can't see the HTTP status of a failed handshake.
 */
import type { SyncTickets } from '../auth/app-clients';
import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import type { DatabaseRules } from '@workspace/database';
import { CloseCode, MAX_CLIENT_MESSAGE_BYTES, SyncHub, type SyncConnection } from '@workspace/sync';
import type { FastifyInstance } from 'fastify';
import { WebSocketServer, type RawData, type WebSocket } from 'ws';
import { SESSION_COOKIE, touch } from '../auth/context';
import { atLeast } from '../access/roles';
import type { AccessEvent, Roles } from '../access/service';
import type { ServerContext } from '../context';
import { pgLogStore } from './log-store';

export interface SyncOptions {
  /** Ping every socket this often; one that hasn't answered the last ping is dropped. */
  heartbeatMs?: number;
  /** Check this often that each socket's session and membership still hold. */
  recheckMs?: number;
  /** Compact the update logs this often (null: never). */
  compactEveryMs?: number | null;
  /** Docs with more stored updates than this get compacted. */
  compactThreshold?: number;
  /** Most sockets one user may have open. */
  maxSocketsPerUser?: number;
  /**
   * Most sockets still being checked (signed in? a member?) at once; past it, upgrades get
   * 503 and clients retry with backoff. Keeps a flood of unauthenticated sockets small.
   */
  maxPending?: number;
  /** A socket not checked by then is closed. */
  authTimeoutMs?: number;
  /** The phone apps' one-time tickets (`?ticket=`; see auth/app-clients.ts). */
  tickets?: SyncTickets;
}

/**
 * What a socket may send before it's been checked: the hello and a first push. The socket
 * is paused meanwhile (nothing more is read off the network), so only what arrived in the
 * same reads waits here; more than this is refused rather than kept in memory.
 */
export const EARLY_MESSAGES = 16;
export const EARLY_BYTES = 1024 * 1024;

const PATH = /^\/api\/sync\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;

interface Client {
  token: string;
  userId: string;
  workspaceId: string;
  connection: SyncConnection;
  alive: boolean;
  /** The roles its policy was made from (to see what a change adds or takes away). */
  roles: Roles;
  /** The ruled databases it's restricted in, and by which rules (likewise). */
  restricted: Map<string, DatabaseRules>;
}

export function syncEndpoint(app: FastifyInstance, ctx: ServerContext, options: SyncOptions = {}) {
  const {
    heartbeatMs = 30_000,
    recheckMs = 60_000,
    compactEveryMs = null,
    compactThreshold = 500,
    maxSocketsPerUser = 50,
    maxPending = 256,
    authTimeoutMs = 10_000,
    tickets,
  } = options;
  const { store } = ctx;
  const publicOrigin = new URL(ctx.config.publicUrl).origin;
  const hub = new SyncHub(pgLogStore(store), {
    onError: (error) => app.log.error({ err: error }, 'sync failed'),
    // Rows added to ruled databases are pending before anyone can be sent their pages.
    beforeAppend: (workspaceId, rows) => ctx.access.appending(workspaceId, rows),
    onAppend: (workspaceId) => {
      ctx.access.schedule(workspaceId);
      ctx.indexer.schedule(workspaceId);
      ctx.notifier.schedule(workspaceId);
      ctx.automations.schedule(workspaceId);
      ctx.webhooks.schedule(workspaceId);
      void ctx.history.follow(workspaceId);
    },
  });
  // Projections and restricted people's edits reach the sockets like the server's own.
  ctx.access.setAppend((workspaceId, updates, userId) =>
    hub.appendFromServer(workspaceId, updates, userId),
  );
  const wss = new WebSocketServer({
    noServer: true,
    maxPayload: MAX_CLIENT_MESSAGE_BYTES,
    perMessageDeflate: false,
  });
  const clients = new Map<WebSocket, Client>();
  /** Sockets being checked: their user, once the session is known (for the per-user cap). */
  const pending = new Map<WebSocket, string | null>();

  /** The session token of an upgrade request; cookies only from our own origin. */
  function tokenOf(request: IncomingMessage): string | null {
    const header = request.headers.authorization;
    const bearer = header ? /^Bearer\s+(\S+)$/i.exec(header)?.[1] : undefined;
    if (bearer) return bearer;
    // A phone app's WebView can't set headers on a socket: it brings a one-time ticket.
    const ticket = new URL(request.url ?? '/', 'http://local').searchParams.get('ticket');
    if (ticket) return tickets?.take(ticket) ?? null;
    // A cookie is sent by the browser whatever page opened the socket: only trust it
    // when the page is ours (cross-site WebSocket hijacking).
    if (request.headers.origin !== publicOrigin) return null;
    const cookies = app.parseCookie(request.headers.cookie ?? '');
    return cookies[SESSION_COOKIE] ?? null;
  }

  async function accept(ws: WebSocket, request: IncomingMessage, workspaceId: string) {
    pending.set(ws, null);
    const timeout = setTimeout(() => ws.terminate(), authTimeoutMs);
    timeout.unref();
    try {
      await check(ws, request, workspaceId);
    } finally {
      clearTimeout(timeout);
      pending.delete(ws);
      // Refused: read again, so the close handshake can finish.
      if (ws.readyState === ws.CLOSING) ws.resume();
    }
  }

  async function check(ws: WebSocket, request: IncomingMessage, workspaceId: string) {
    // Messages that arrive while the session is being checked wait their turn, a few at
    // most: the socket is paused (see EARLY_BYTES).
    const early: { data: RawData; binary: boolean }[] = [];
    let earlyBytes = 0;
    const hold = (data: RawData, binary: boolean) => {
      earlyBytes += Array.isArray(data)
        ? data.reduce((n, b) => n + b.length, 0)
        : (data as Buffer | ArrayBuffer).byteLength;
      if (early.length >= EARLY_MESSAGES || earlyBytes > EARLY_BYTES) {
        early.length = 0;
        ws.close(1008, 'Too much before signing in');
        return;
      }
      early.push({ data, binary });
    };
    ws.on('message', hold);
    ws.on('error', (error) => app.log.debug({ err: error }, 'sync socket error'));
    ws.pause();

    const token = tokenOf(request);
    const found = token ? await store.accounts.sessionByToken(token) : null;
    if (!found || !token) {
      ws.close(CloseCode.unauthenticated, 'Sign in again');
      return;
    }
    if (ws.readyState !== ws.OPEN) return;
    pending.set(ws, found.user.id);
    await touch(ctx, found.session);
    const role = await store.roleOf(workspaceId, found.user.id);
    if (!role) {
      ws.close(CloseCode.forbidden, 'No access to this workspace');
      return;
    }
    // Open sockets and ones being checked alongside this one (all at once, they'd race).
    let open = 0;
    for (const c of clients.values()) if (c.userId === found.user.id) open++;
    for (const [other, userId] of pending) if (other !== ws && userId === found.user.id) open++;
    if (open >= maxSocketsPerUser) {
      ws.close(1013, 'Too many connections');
      return;
    }
    // Workspaces from before the members doc, or a missed refresh: catch it up first.
    await ctx.members.refresh(workspaceId).catch((error: unknown) => {
      app.log.warn({ err: error, workspaceId }, 'members doc refresh failed');
    });
    if (ws.readyState !== ws.OPEN) return;

    // What this person may read and write, doc by doc (see access/service.ts).
    const access = await ctx.access.workspace(workspaceId);
    const roles = access.roles(found.user.id);
    // Their projections of ruled databases, before they can ask for them.
    await access.prepare(roles);
    if (ws.readyState !== ws.OPEN) return;
    const connection = hub.connect(
      workspaceId,
      {
        send: (data) => ws.send(data, { binary: true }),
        buffered: () => ws.bufferedAmount,
        close: (code, reason) => ws.close(code, reason),
      },
      {
        userId: found.user.id,
        userName: found.user.name,
        policy: access.policy(roles, found.user.id),
        scopes: access.accessScopes(roles, found.user.id),
        reconcile: (known, cursor, deviceId) => access.reconcile(roles, known, cursor, deviceId),
        reconcilePartial: (deviceId) => access.reconcilePartial(roles, deviceId),
      },
    );
    const client: Client = {
      token,
      userId: found.user.id,
      workspaceId,
      connection,
      alive: true,
      roles,
      restricted: access.restrictedDatabases(roles),
    };
    clients.set(ws, client);
    const receive = (data: RawData, binary: boolean) => {
      if (!binary) connection.close(CloseCode.protocol, 'Binary messages only');
      else connection.receive(data as Buffer);
    };
    ws.off('message', hold);
    ws.on('message', receive);
    ws.on('pong', () => (client.alive = true));
    ws.on('close', () => {
      clients.delete(ws);
      connection.onSocketClosed();
    });
    for (const m of early) receive(m.data, m.binary);
    ws.resume();
    app.log.debug({ userId: found.user.id, workspaceId }, 'sync connected');
  }

  const onUpgrade = (request: IncomingMessage, socket: Duplex, head: Buffer) => {
    const path = new URL(request.url ?? '/', 'http://local').pathname;
    const match = PATH.exec(path);
    socket.on('error', () => {});
    if (!match) {
      socket.end('HTTP/1.1 404 Not Found\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
      return;
    }
    if (pending.size >= maxPending) {
      socket.end(
        'HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\nRetry-After: 1\r\nContent-Length: 0\r\n\r\n',
      );
      return;
    }
    wss.handleUpgrade(request, socket, head, (ws) => {
      accept(ws, request, match[1]!.toLowerCase()).catch((error: unknown) => {
        app.log.error({ err: error }, 'sync upgrade failed');
        ws.close(1011, 'Server error');
      });
    });
  };
  app.server.on('upgrade', onUpgrade);

  // Drop sockets that stopped answering (a laptop that went to sleep, a dead NAT entry).
  const heartbeat = setInterval(() => {
    for (const [ws, client] of clients) {
      if (!client.alive) {
        ws.terminate();
        continue;
      }
      client.alive = false;
      ws.ping();
    }
  }, heartbeatMs);
  heartbeat.unref();

  // Signed out elsewhere, disabled, or removed from the workspace: close the socket.
  let rechecking = false;
  const recheck = setInterval(() => {
    if (rechecking) return;
    rechecking = true;
    void (async () => {
      for (const [ws, client] of [...clients]) {
        const found = await store.accounts.sessionByToken(client.token);
        if (!found) {
          ws.close(CloseCode.unauthenticated, 'Signed out');
        } else if (!(await store.roleOf(client.workspaceId, client.userId))) {
          ws.close(CloseCode.forbidden, 'No access to this workspace');
        } else {
          // A device that only syncs is still using its session: keep it from expiring.
          await touch(ctx, found.session);
        }
      }
    })()
      .catch((error: unknown) => app.log.warn({ err: error }, 'sync session check failed'))
      .finally(() => (rechecking = false));
  }, recheckMs);
  recheck.unref();

  // Merge long update logs into one row per doc, then tell the sockets.
  let compacting = false;
  const compaction =
    compactEveryMs === null
      ? null
      : setInterval(() => {
          if (compacting) return;
          compacting = true;
          void compactAll()
            .catch((error: unknown) => app.log.warn({ err: error }, 'compaction failed'))
            .finally(() => (compacting = false));
        }, compactEveryMs);
  compaction?.unref();
  async function compactAll() {
    const { rows } = await store.pool.query<{ id: string }>('SELECT id FROM workspaces');
    for (const { id } of rows) {
      let changed = 0;
      for (const doc of await store.docsToCompact(id, compactThreshold)) {
        if ((await store.compactDoc(id, doc)) !== null) changed++;
      }
      if (changed > 0) {
        hub.notify(id);
        ctx.indexer.schedule(id);
        ctx.notifier.schedule(id);
        ctx.automations.schedule(id);
        ctx.webhooks.schedule(id);
        app.log.info({ workspaceId: id, docs: changed }, 'compacted');
      }
    }
  }

  app.addHook('preClose', async () => {
    stopAccess();
    clearInterval(heartbeat);
    clearInterval(recheck);
    if (compaction) clearInterval(compaction);
    app.server.off('upgrade', onUpgrade);
    hub.closeAll(CloseCode.goingAway, 'Server restarting');
    // Give clients a moment to finish the close handshake, then cut the rest.
    const deadline = Date.now() + 2000;
    while (clients.size > 0 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    for (const ws of clients.keys()) ws.terminate();
    wss.close();
  });

  // Access changed: each connection of the workspace gets its new policy and scopes, the
  // docs it gained (whole) and the ones it lost.
  const stopAccess = ctx.access.onChange((event) => {
    for (const client of clients.values()) {
      if (client.workspaceId !== event.workspaceId) continue;
      void reauthorize(client, event).catch((error: unknown) =>
        app.log.error({ err: error }, 'reauthorize failed'),
      );
    }
  });
  async function reauthorize(client: Client, event: AccessEvent) {
    const access = await ctx.access.workspace(client.workspaceId);
    const roles = access.roles(client.userId);
    const old = client.roles;
    client.roles = roles;
    const readable = (r: Roles, scopeId: string) => atLeast(r.get(scopeId), 'view');
    const gainedScopes = [...roles.keys()].filter(
      (id) => readable(roles, id) && !readable(old, id),
    );
    const lostScopes = [...old.keys()].filter((id) => readable(old, id) && !readable(roles, id));
    const gained = new Set(gainedScopes.flatMap((id) => access.docsIn(id)));
    const lost = new Set(lostScopes.flatMap((id) => access.docsIn(id)));
    if (event.kind === 'moved') {
      for (const docId of event.docIds) {
        const before = readable(old, event.from);
        const after = readable(roles, event.to);
        if (after && !before) gained.add(docId);
        if (before && !after) lost.add(docId);
      }
    }
    for (const docId of gained) lost.delete(docId);
    await rulesChanges(client, event, roles, gained, lost);
    client.connection.reauthorize({
      policy: access.policy(roles, client.userId),
      scopes: access.accessScopes(roles, client.userId),
      gained: [...gained],
      lost: [...lost],
      lostScopes,
      reconcile: (known, cursor, deviceId) => access.reconcile(roles, known, cursor, deviceId),
      reconcilePartial: (deviceId) => access.reconcilePartial(roles, deviceId),
    });
  }

  /**
   * Row and field rules: a ruled database it now gets in the other form (a projection, or
   * whole) is taken away and sent again; the pages (and comments) of rows it no longer
   * sees go, of rows it now sees come.
   */
  async function rulesChanges(
    client: Client,
    event: AccessEvent,
    roles: Roles,
    gained: Set<string>,
    lost: Set<string>,
  ) {
    const access = await ctx.access.workspace(client.workspaceId);
    const userId = client.userId;
    const both = (rowId: string) => [rowId, `comments:${rowId}`];
    if (event.kind === 'rows') {
      const rules = client.restricted.get(event.databaseId);
      if (!rules || rules.rows.length === 0) return;
      for (const change of event.changes) {
        const was = change.before === null || change.before.includes(userId);
        const now = change.after.includes(userId);
        // Not known before: it may have had the page, so it's told either way.
        if (now && (!was || change.before === null))
          for (const d of both(change.rowId)) gained.add(d);
        if (!now && was) for (const d of both(change.rowId)) lost.add(d);
      }
      return;
    }
    await access.prepare(roles);
    const old = client.restricted;
    const current = access.restrictedDatabases(roles);
    client.restricted = current;
    for (const databaseId of new Set([...old.keys(), ...current.keys()])) {
      const before = old.get(databaseId);
      const after = current.get(databaseId);
      if (before === after) continue;
      if (!before !== !after) {
        // The other form: thrown away, then sent whole (or as their projection).
        lost.add(databaseId);
        gained.add(databaseId);
        const device = client.connection.device;
        if (device) {
          await access.noteDeviceForm(device, databaseId, !!after);
        }
      }
      const rows = after
        ? access.restrictions.rowIdsOf(databaseId)
        : await access.rowIdsIn(databaseId);
      for (const rowId of rows) {
        const was = !before || access.rowVisibleTo(userId, databaseId, rowId, before);
        const now = !after || access.rowVisibleTo(userId, databaseId, rowId, after);
        for (const d of both(rowId)) {
          if (was && !now) {
            lost.add(d);
            gained.delete(d);
          } else if (!was && now) {
            gained.add(d);
            lost.delete(d);
          }
        }
      }
    }
  }

  /** Close a user's sockets on a workspace (see `Realtime.disconnect`). */
  function disconnect(workspaceId: string, userId: string, removed: boolean) {
    for (const [ws, client] of clients) {
      if (client.workspaceId !== workspaceId || client.userId !== userId) continue;
      if (removed) ws.close(CloseCode.forbidden, 'No access to this workspace');
      else ws.close(CloseCode.goingAway, 'Your access changed');
    }
  }

  return { hub, compactAll, clients, disconnect };
}
