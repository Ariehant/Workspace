/**
 * The hub: one small process per person on this computer, on one port of 127.0.0.1, that
 * the Workspace apps sync through. It speaks the server's sync protocol (`SyncHub` over its
 * own SQLite log) at the server's paths, so an app talks to it as to a server:
 *
 * - `WS  /api/sync/<workspace>`: sync (the desktop holds every doc, as with a server).
 * - `HEAD/GET/PUT /api/workspaces/<workspace>/files/<id>`: attachments.
 * - `GET /hub/info`, `POST /hub/workspaces`, `POST /hub/shutdown`.
 * - `POST /hub/upstream/<workspace>` (the server and token, and the device secret for
 *   encrypted teamspaces, from the app; `DELETE` while it pauses syncing),
 *   `POST /hub/sync/<id>` (Sync now) and `GET /hub/status/<id>`: see `upstream.ts`.
 *
 * Every request needs the token from `hub.json` (readable by this user only), and a `Host`
 * of 127.0.0.1 or localhost at the hub's port (a web page can't reach it by a rebound name).
 * Only programs on this computer use it, never a web page: any request with an `Origin` is
 * refused, and it sends no CORS headers.
 *
 * It exits by itself once nothing has used it for `idleMs` (no socket open, no request):
 * the apps start it again when they need it.
 */
import { randomBytes, timingSafeEqual } from 'node:crypto';
import {
  createReadStream,
  createWriteStream,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import {
  CloseCode,
  MAX_CLIENT_MESSAGE_BYTES,
  PROTOCOL_VERSION,
  SyncHub,
  type AccessScope,
  type DocPolicy,
  type SyncConnection,
} from '@workspace/sync';
import { WebSocketServer, type WebSocket } from 'ws';
import { AGENTS_SETTING, API_PATH, MCP_PATH, localApi } from './api';
import { HUB_API, HUB_PORT, dbPath, filesDir, hubFilePath, lockPath, type HubFile } from './paths';
import { HubStore } from './store';
import {
  AgentInputError,
  addAgentClient,
  agentClients,
  removeAgentClient,
  updateAgentClient,
} from './agents';
import { Upstream, UpstreamError, type AccessNews } from './upstream';
import { credentialUrlProblem } from './secure-url';

export interface HubOptions {
  dir: string;
  /** The app version this hub comes with. */
  version: string;
  /** The port to ask for first (`HUB_PORT`); 0: any free port. */
  port?: number;
  /** Exit after this long unused (60 s). */
  idleMs?: number;
  log?: (line: string) => void;
  /** Called once the hub has shut down (the process exits). */
  onClosed?: () => void;
}

export interface RunningHub {
  port: number;
  token: string;
  store: HubStore;
  sync: SyncHub;
  /** Open sync sockets. */
  connections(): number;
  upstream: Upstream;
  close(): Promise<void>;
}

/** Another hub holds the lock (and is alive). */
export class HubRunningError extends Error {
  constructor(readonly pid: number) {
    super(`A hub is already running (pid ${pid})`);
  }
}

const IDLE_MS = 60_000;
/** Sockets are pinged this often (the apps drop a link silent for 75 s). */
const PING_MS = 30_000;
/** Attachments up to this size. */
const MAX_FILE_BYTES = 1024 * 1024 * 1024;
const SYNC_PATH = /^\/api\/sync\/([A-Za-z0-9_-]{1,128})$/;
const AGENT_CLIENT_PATH = /^\/hub\/agents\/clients(?:\/([A-Za-z0-9_-]{16,64}))?$/;
const HUB_WORKSPACE_PATH = /^\/hub\/(upstream|sync|status)\/([A-Za-z0-9_-]{1,128})$/;
const FILE_PATH = /^\/api\/workspaces\/([A-Za-z0-9_-]{1,128})\/files\/([A-Za-z0-9_.-]{1,128})$/;
/** The person on this computer, as the hub's presence names them. */
const LOCAL_USER = 'local';

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
};

/** Take `hub.lock` (or throw `HubRunningError`); a lock left by a dead process is taken over. */
function lock(dir: string): void {
  const path = lockPath(dir);
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      writeFileSync(path, String(process.pid), { flag: 'wx', mode: 0o600 });
      return;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      const pid = Number(readFileSync(path, 'utf8'));
      if (pid && alive(pid)) throw new HubRunningError(pid);
      rmSync(path, { force: true });
    }
  }
  throw new Error('Could not take the hub lock');
}

function listen(server: ReturnType<typeof createServer>, port: number): Promise<number> {
  return new Promise((resolve, reject) => {
    const onError = (error: NodeJS.ErrnoException) => {
      server.off('listening', onListening);
      reject(error);
    };
    const onListening = () => {
      server.off('error', onError);
      resolve((server.address() as AddressInfo).port);
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(port, '127.0.0.1');
  });
}

export async function startHub(options: HubOptions): Promise<RunningHub> {
  const { dir, version } = options;
  const log = options.log ?? (() => {});
  const idleMs = options.idleMs ?? IDLE_MS;
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  lock(dir);
  let store: HubStore;
  try {
    store = new HubStore(dbPath(dir));
  } catch (error) {
    rmSync(lockPath(dir), { force: true });
    throw error;
  }
  const token = randomBytes(32).toString('base64url');
  const tokenBytes = Buffer.from(`Bearer ${token}`);
  const sync = new SyncHub(store, {
    onError: (error) => log(`sync error: ${String(error)}`),
    onAppend: (workspaceId) => upstream.appended(workspaceId),
  });
  /** The apps' connections, per workspace (to pass the server's access changes on). */
  const local = new Map<string, Set<SyncConnection>>();
  /**
   * Every doc, for the person here; the scope an app names for a new doc is kept (the server
   * needs it to place the doc on the next sync).
   */
  const policyFor = (workspaceId: string): DocPolicy => ({
    canRead: () => true,
    canWrite: (docId, scope) => {
      if (scope) store.setDocScope(workspaceId, docId, scope);
      return true;
    },
  });
  const scopesOf = (workspaceId: string) =>
    (store.upstream(workspaceId).scopes as AccessScope[] | null) ?? undefined;
  const passOn = (workspaceId: string, news: AccessNews) => {
    for (const connection of local.get(workspaceId) ?? []) {
      if (news.reset) {
        for (const docId of news.reset) connection.resetDoc(docId);
        continue;
      }
      connection.reauthorize({
        policy: policyFor(workspaceId),
        scopes: news.scopes ?? scopesOf(workspaceId) ?? [],
        gained: [],
        lost: news.lost ?? [],
        lostScopes: news.lostScopes ?? [],
      });
    }
  };
  const upstream: Upstream = new Upstream(store, sync, filesDir(dir), passOn, log);
  const api = localApi(store, sync, () => `http://127.0.0.1:${port}`, version);
  const sockets = new Set<WebSocket>();
  let requests = 0;
  let lastUsed = Date.now();
  let closing: Promise<void> | null = null;
  let port = 0;

  const authorized = (request: IncomingMessage) => {
    // A browser sends Origin (pages, and a page's WebSocket); the apps' own calls never do.
    if (request.headers.origin !== undefined) return false;
    const host = request.headers.host ?? '';
    if (host !== `127.0.0.1:${port}` && host !== `localhost:${port}`) return false;
    const given = Buffer.from(request.headers.authorization ?? '');
    return given.length === tokenBytes.length && timingSafeEqual(given, tokenBytes);
  };

  const json = (res: ServerResponse, status: number, body: unknown) => {
    const text = JSON.stringify(body);
    res.writeHead(status, {
      'content-type': 'application/json',
      'content-length': Buffer.byteLength(text),
    });
    res.end(text);
  };
  const fail = (res: ServerResponse, status: number, error: string, message: string) =>
    json(res, status, { error, message });

  const readJson = async (request: IncomingMessage): Promise<Record<string, unknown>> => {
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of request) {
      size += (chunk as Buffer).length;
      if (size > 64 * 1024) throw new Error('Too large');
      chunks.push(chunk as Buffer);
    }
    const value: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
    return value && typeof value === 'object' ? (value as Record<string, unknown>) : {};
  };

  const filePath = (workspaceId: string, id: string) => join(filesDir(dir), workspaceId, id);

  const info = () => ({
    version,
    api: HUB_API,
    sync: PROTOCOL_VERSION,
    pid: process.pid,
    connections: sockets.size,
    workspaces: store.workspaces(),
  });

  async function handle(request: IncomingMessage, res: ServerResponse) {
    const url = new URL(request.url ?? '/', 'http://hub');
    const method = request.method ?? 'GET';
    if (method === 'GET' && url.pathname === '/hub/info') return json(res, 200, info());
    if (method === 'POST' && url.pathname === '/hub/workspaces') {
      const body = await readJson(request);
      const id = typeof body.id === 'string' ? body.id : '';
      if (!/^[A-Za-z0-9_-]{1,128}$/.test(id)) return fail(res, 400, 'invalid', 'Bad workspace id');
      const name = typeof body.name === 'string' ? body.name.slice(0, 200) : '';
      const known = store.hasWorkspace(id);
      store.ensureWorkspace(id, name);
      return json(res, known ? 200 : 201, { id, latest: store.latestSync(id) });
    }
    const scoped = HUB_WORKSPACE_PATH.exec(url.pathname);
    if (scoped) {
      const [, action, workspaceId] = scoped as unknown as [string, string, string];
      if (action === 'status' && method === 'GET') {
        return json(res, 200, upstream.status(workspaceId));
      }
      if (action === 'upstream' && method === 'POST') {
        const body = await readJson(request);
        const { server: address, token: secret, deviceId, deviceSecret, deviceName } = body;
        if (
          typeof address !== 'string' ||
          !/^https?:\/\/\S+$/.test(address) ||
          typeof secret !== 'string' ||
          typeof deviceId !== 'string' ||
          (deviceSecret !== undefined && typeof deviceSecret !== 'string') ||
          (deviceName !== undefined && typeof deviceName !== 'string')
        ) {
          return fail(res, 400, 'invalid', 'Give the server, token and device id');
        }
        // For encrypted teamspaces (optional): 64 bytes, base64.
        const deviceKey =
          typeof deviceSecret === 'string' ? Buffer.from(deviceSecret, 'base64') : undefined;
        if (deviceKey && deviceKey.byteLength !== 64) {
          return fail(res, 400, 'invalid', 'The device secret is 64 bytes');
        }
        const insecure = credentialUrlProblem(address);
        if (insecure) return fail(res, 400, 'insecure', insecure);
        upstream.link(workspaceId, {
          server: address.replace(/\/+$/, ''),
          token: secret,
          deviceId,
          deviceSecret: deviceKey ? new Uint8Array(deviceKey) : undefined,
          deviceName: typeof deviceName === 'string' ? deviceName.slice(0, 100) : undefined,
        });
        return json(res, 200, upstream.status(workspaceId));
      }
      if (action === 'upstream' && method === 'DELETE') {
        upstream.unlink(workspaceId);
        return json(res, 200, upstream.status(workspaceId));
      }
      if (action === 'sync' && method === 'POST') {
        try {
          const summary = await upstream.syncNow(workspaceId);
          return json(res, 200, { ...summary, ...upstream.status(workspaceId) });
        } catch (error) {
          const code = error instanceof UpstreamError ? error.code : 'failed';
          const status = code === 'not_linked' ? 409 : code === 'unauthorized' ? 401 : 502;
          return fail(res, status, code, error instanceof Error ? error.message : String(error));
        }
      }
    }
    if (method === 'POST' && url.pathname === '/hub/shutdown') {
      json(res, 200, { ok: true });
      setImmediate(() => void close());
      return;
    }
    // AI apps on this computer (through the stdio bridge), and their switch.
    const agent = MCP_PATH.exec(url.pathname);
    if (agent) return api.mcp(request, res, agent[1]!);
    if (url.pathname === '/hub/agents') {
      if (method === 'POST') {
        const body = await readJson(request);
        store.setSetting(AGENTS_SETTING, body.enabled === true);
      }
      return json(res, 200, {
        enabled: store.setting(AGENTS_SETTING, false),
        clients: agentClients(store),
      });
    }
    // The AI apps set up here (see agents.ts): add, change what one may do, remove.
    const agentPath = AGENT_CLIENT_PATH.exec(url.pathname);
    if (agentPath) {
      const id = agentPath[1];
      try {
        if (!id && method === 'POST') {
          return json(res, 201, addAgentClient(store, await readJson(request)));
        }
        if (id && method === 'POST') {
          const changed = updateAgentClient(store, id, await readJson(request));
          return changed ? json(res, 200, changed) : fail(res, 404, 'not_found', 'No such app');
        }
        if (id && method === 'DELETE') {
          return removeAgentClient(store, id)
            ? json(res, 200, { removed: true })
            : fail(res, 404, 'not_found', 'No such app');
        }
      } catch (error) {
        if (error instanceof AgentInputError) return fail(res, 400, 'invalid', error.message);
        throw error;
      }
      return fail(res, 405, 'method_not_allowed', 'Not allowed');
    }
    const v1 = API_PATH.exec(url.pathname);
    if (v1) {
      const [, workspaceId, path] = v1 as unknown as [string, string, string];
      return api.handle(request, res, workspaceId, `${path}${url.search}`);
    }
    const file = FILE_PATH.exec(url.pathname);
    if (file) {
      const [, workspaceId, id] = file as unknown as [string, string, string];
      let known = store.file(workspaceId, id);
      // Made on another computer: the server has it (if this workspace syncs with one).
      if (!known && method === 'GET') {
        if (await upstream.fetchFile(workspaceId, id).catch(() => false)) {
          known = store.file(workspaceId, id);
        }
      }
      if (method === 'HEAD' || method === 'GET') {
        if (!known) return fail(res, 404, 'not_found', 'No such file');
        const path = filePath(workspaceId, id);
        let size: number;
        try {
          size = statSync(path).size;
        } catch {
          return fail(res, 404, 'not_found', 'No such file');
        }
        res.writeHead(200, {
          'content-type': known.mime,
          'content-length': size,
          'x-file-name': encodeURIComponent(known.name),
        });
        if (method === 'HEAD') return res.end();
        await pipeline(createReadStream(path), res);
        return;
      }
      if (method === 'PUT') {
        if (!store.hasWorkspace(workspaceId)) {
          return fail(res, 404, 'not_found', 'No such workspace on this hub');
        }
        let name = 'Untitled';
        try {
          name = decodeURIComponent(String(request.headers['x-file-name'] ?? '')) || name;
        } catch {
          // Keep the default.
        }
        const mime = String(request.headers['x-file-mime'] ?? 'application/octet-stream');
        const target = filePath(workspaceId, id);
        mkdirSync(join(filesDir(dir), workspaceId), { recursive: true });
        const partial = `${target}.part`;
        let size = 0;
        request.on('data', (chunk: Buffer) => {
          size += chunk.length;
          if (size > MAX_FILE_BYTES) request.destroy(new Error('Too large'));
        });
        try {
          await pipeline(request, createWriteStream(partial));
        } catch {
          rmSync(partial, { force: true });
          if (size > MAX_FILE_BYTES) return fail(res, 413, 'too_large', 'File too large');
          return;
        }
        renameSync(partial, target);
        store.addFile(workspaceId, { id, name: name.slice(0, 500), mime, size });
        upstream.fileAdded(workspaceId);
        return json(res, 201, { ok: true });
      }
    }
    return fail(res, 404, 'not_found', 'Not found');
  }

  const server = createServer((request, res) => {
    lastUsed = Date.now();
    if (closing) return fail(res, 503, 'closing', 'The hub is shutting down');
    if (request.headers.origin !== undefined) {
      return fail(res, 403, 'forbidden', 'Web pages can’t use the hub.');
    }
    if (!authorized(request)) return fail(res, 401, 'unauthorized', 'Not authorized');
    requests++;
    res.on('close', () => {
      requests--;
      lastUsed = Date.now();
    });
    handle(request, res).catch((error: unknown) => {
      log(`request failed: ${String(error)}`);
      if (!res.headersSent) fail(res, 500, 'error', 'Hub error');
      else res.destroy();
    });
  });

  const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_CLIENT_MESSAGE_BYTES });
  server.on('upgrade', (request, socket, head) => {
    lastUsed = Date.now();
    socket.on('error', () => {});
    const match = SYNC_PATH.exec(new URL(request.url ?? '/', 'http://hub').pathname);
    if (closing || !match || !authorized(request)) {
      socket.end(
        `HTTP/1.1 ${match ? 401 : 404} ${match ? 'Unauthorized' : 'Not Found'}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`,
      );
      return;
    }
    const workspaceId = match[1]!;
    wss.handleUpgrade(request, socket, head, (ws) => {
      store.ensureWorkspace(workspaceId);
      sockets.add(ws);
      let alive = true;
      const connection = sync.connect(
        workspaceId,
        {
          send: (data) => ws.send(data, { binary: true }),
          buffered: () => ws.bufferedAmount,
          close: (code, reason) => ws.close(code, reason),
        },
        // One person, every doc; the server's scopes once the workspace has synced with one
        // (a local workspace has none: the app keeps its own sections).
        {
          userId: LOCAL_USER,
          userName: 'This computer',
          policy: policyFor(workspaceId),
          scopes: scopesOf(workspaceId),
        },
      );
      let connections = local.get(workspaceId);
      if (!connections) local.set(workspaceId, (connections = new Set()));
      connections.add(connection);
      ws.on('message', (data, binary) => {
        lastUsed = Date.now();
        if (!binary) connection.close(CloseCode.protocol, 'Binary messages only');
        else connection.receive(data as Buffer);
      });
      ws.on('pong', () => (alive = true));
      const pinger = setInterval(() => {
        if (!alive) return ws.terminate();
        alive = false;
        ws.ping();
      }, PING_MS);
      ws.on('close', () => {
        clearInterval(pinger);
        sockets.delete(ws);
        lastUsed = Date.now();
        connection.onSocketClosed();
        local.get(workspaceId)?.delete(connection);
      });
      ws.on('error', () => {});
    });
  });

  try {
    try {
      port = await listen(server, options.port ?? HUB_PORT);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EADDRINUSE') throw error;
      port = await listen(server, 0);
    }
  } catch (error) {
    store.close();
    rmSync(lockPath(dir), { force: true });
    throw error;
  }

  // Tell the apps where it is: written last, so they never find a hub that isn't listening.
  const file: HubFile = {
    port,
    token,
    pid: process.pid,
    version,
    api: HUB_API,
    sync: PROTOCOL_VERSION,
  };
  const temp = `${hubFilePath(dir)}.${process.pid}.tmp`;
  writeFileSync(temp, JSON.stringify(file), { mode: 0o600 });
  renameSync(temp, hubFilePath(dir));
  log(`hub ${version} listening on 127.0.0.1:${port}`);

  const idle = setInterval(
    () => {
      if (sockets.size === 0 && requests === 0 && Date.now() - lastUsed >= idleMs) {
        log('idle: shutting down');
        void close();
      }
    },
    Math.max(50, Math.min(5_000, Math.floor(idleMs / 4))),
  );

  function close(): Promise<void> {
    closing ??= (async () => {
      clearInterval(idle);
      upstream.close();
      sync.closeAll(CloseCode.goingAway, 'Hub shutting down');
      for (const ws of sockets) ws.terminate();
      wss.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      // Keep the log short for next time.
      try {
        for (const w of store.workspaces()) store.compact(w.id);
      } catch (error) {
        log(`compaction failed: ${String(error)}`);
      }
      store.close();
      // Only this hub's file: a newer hub may have written its own meanwhile.
      try {
        const current = JSON.parse(readFileSync(hubFilePath(dir), 'utf8')) as HubFile;
        if (current.pid === process.pid) rmSync(hubFilePath(dir), { force: true });
      } catch {
        // Already gone.
      }
      rmSync(lockPath(dir), { force: true });
      log('hub closed');
      options.onClosed?.();
    })();
    return closing;
  }

  return { port, token, store, sync, upstream, connections: () => sockets.size, close };
}
