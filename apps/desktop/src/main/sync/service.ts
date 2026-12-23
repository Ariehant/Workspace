/**
 * Sync with a server (Phase 4): the account, the chosen workspace, and a `SyncClient`
 * that replicates the local database's docs through `/api/sync/<workspace>`.
 *
 * Every workspace syncs this way with the local hub (`hub.ts`), the small process on 127.0.0.1
 * that the Workspace apps on this computer share. A workspace on a server reaches it through
 * the hub, only when the person asks (Sync now, Ctrl+S); meanwhile a *signal* connection to the
 * server keeps presence, the online check and notifications live.
 *
 * Local changes are queued in the database's outbox by the DocManager (in the same
 * transaction as the change), so nothing is lost if the app quits offline; the
 * server's changes go through the DocManager too, so windows, search and history see
 * them like any other change. Attachments upload in the background and download when
 * a page shows one this device doesn't have.
 */
import { randomBytes, randomUUID } from 'node:crypto';
import { hostname } from 'node:os';
import { decodeInviteCode, parseNotification, type NotificationData } from '@workspace/core';
import {
  LocalSyncStore,
  SYNC_ACCESS,
  SYNC_CURSOR,
  SYNC_ORIGIN,
  type DocManager,
  type FileStore,
  type SqliteStore,
} from '@workspace/storage-local';
import {
  CloseCode,
  SyncClient,
  TransferQueue,
  TransferRefused,
  type TransferContext,
  type TransferRequest,
  type TransferSnapshot,
  type ClientStore,
  type PingResult,
  type SyncStatus,
} from '@workspace/sync';
import { safeStorage } from 'electron';
import WebSocket from 'ws';
import type {
  LocalAgentChange,
  LocalAgentClient,
  LocalAgentsInfo,
  Result,
  SavedServerInfo,
  SyncEnable,
  SyncInfo,
  SyncServerInfo,
  SyncScope,
  SyncJoin,
  SyncSignIn,
  TeamRequest,
} from '../../shared/ipc';
import { ApiError, ServerApi, normalizeServerUrl, type Account } from './api';
import { credentialUrlProblem, hubRequest } from '@workspace/hub/client';
import type { AgentClient } from '@workspace/hub';
import { connectHub, hubEnabled, syncAuto, type HubLink } from './hub';
import { signInWithBrowser } from './oidc';
import { connectedSignIn, type ConnectedSignIn } from './connected-signin';
import { SecretSlot, secretPolicy, type StoredSecret } from '../secrets';
import ssh2 from 'ssh2';
import { SERVERS, SavedServers, type ServerWorkspace } from './servers';
import { SshTunnel } from './ssh-tunnel';
import { ServerTunnels } from './tunnels';
import { newSshKeyPair } from '../ssh-keys';

const CONFIG = 'sync.config';
const ACCOUNT = 'sync.account';
const TOKEN = 'sync.token';
/** This computer's device secret for encrypted teamspaces (sealed by the keyring). */
const E2E_DEVICE = 'sync.e2eDevice';
/** Syncing is paused (still signed in, the workspace kept): nothing goes to or comes from the server. */
const PAUSED = 'sync.paused';
/**
 * This database's workspace on the local hub. A sync setting (`sync.`), so a backup leaves it
 * out: a restored workspace starts a new one on the hub instead of taking back the hub's log
 * of what came after the backup.
 */
const HUB_WORKSPACE = 'sync.hub';

/** The hub's side of AI apps on this computer (the app adds how to start the bridge). */
type LocalAgents = Pick<LocalAgentsInfo, 'enabled' | 'workspaceId' | 'clients'>;

interface HubWorkspace {
  workspaceId: string;
  deviceId: string;
  /** Its full state was queued for the hub (once; afterwards only changes go). */
  uploaded: boolean;
}

/** What the hub says about syncing with the server (`GET /hub/status/<workspace>`). */
interface HubSyncStatus {
  linked: boolean;
  syncing: boolean;
  pending: number;
  /** The newest seq of the hub's log (this app has it all once its cursor is there). */
  latest: number;
  lastSyncedAt: number | null;
  error: string | null;
  /** Attachments between the hub and the server (an older hub doesn't say). */
  transfers?: TransferSnapshot;
  /** Encrypted teamspaces on this computer (null: it can't use them; an older hub doesn't say). */
  e2e?: HubE2eStatus | null;
}

interface HubE2eStatus {
  waiting: string[];
  held: number;
  locked: number;
  broken: number;
  error: string | null;
}

/** Files still moving or waiting in a queue's snapshot. */
const transfersBusy = (snapshot: TransferSnapshot | undefined) =>
  !!snapshot && (snapshot.active.length > 0 || snapshot.queued.up + snapshot.queued.down > 0);

/** This app's line and the hub's, shown as one (this app's first: it goes to the hub first). */
function mergeTransfers(
  own: TransferSnapshot,
  hub: TransferSnapshot | undefined,
): TransferSnapshot {
  if (!hub) return own;
  return {
    active: [...own.active, ...hub.active],
    next: [...own.next, ...hub.next].slice(0, 5),
    retrying: [...own.retrying, ...hub.retrying],
    queued: { up: own.queued.up + hub.queued.up, down: own.queued.down + hub.queued.down },
  };
}

/** A signal connection reads and writes no docs. */
const NO_DOCS: ClientStore = {
  cursor: () => 0,
  pending: () => [],
  acknowledge: () => {},
  applyRemote: () => {},
};

/** Where the `SyncClient` connects: the server, or the local hub. */
interface Target {
  kind: 'server' | 'hub';
  workspaceId: string;
  deviceId: string;
  api: () => ServerApi;
  url: () => string;
  token: () => string;
}

interface SyncConfig {
  workspaceId: string;
  workspaceName: string;
  /** Identifies this database to the server (its updates aren't sent back to it). */
  deviceId: string;
}

interface StoredAccount extends Account {
  server: string;
}

/** Settings carried into a fresh database when this device takes the server's workspace. */
export type CarrySettings = Record<string, unknown>;

export interface SyncDeps {
  store: SqliteStore;
  manager: DocManager;
  files: FileStore;
  broadcast: (info: SyncInfo) => void;
  openExternal: (url: string) => Promise<void>;
  /** Start over with an empty database holding these settings (then restart). */
  replaceWorkspace: (settings: CarrySettings) => void;
}

const message = (error: unknown) =>
  error instanceof ApiError || error instanceof Error ? error.message : String(error);

const deviceName = () => {
  try {
    return hostname().slice(0, 100);
  } catch {
    return 'Desktop';
  }
};

/**
 * A connection never opened (its URL would send the token unprotected): the client stops, with
 * the reason, instead of retrying.
 */
function refuse(handlers: { onClose: (code: number, reason: string) => void }, reason: string) {
  queueMicrotask(() => handlers.onClose(CloseCode.forbidden, reason));
  return { send: () => {}, close: () => {} };
}

/** No word from the server for this long (it pings every 30 s): the link is dead. */
const SILENCE_MS = 75_000;
/** Waits between asking for an attachment the server doesn't have yet (~30 s in all). */
const FILE_WAITS_MS = [500, 1000, 2000, 4000, 8000, 15000];
/** Try the hub again after this long when it couldn't be started. */
const HUB_RETRY_MS = 30_000;

export class SyncService {
  private client: SyncClient | null = null;
  /** Docs the windows show (presence), kept across reconnects and new clients. */
  private readonly presenceDocs = new Set<string>();
  /** Where others' presence goes (the windows); see `presence.ts`. */
  readonly presence: {
    onAwareness?: (docId: string, update: Uint8Array) => void;
    onRejoin?: () => void;
    /** Someone asked who's there (answered already); see `presence.ts`. */
    onPinged?: (ping: { docId: string; fromId: string; fromName: string; manual: boolean }) => void;
    /** Someone answered this device's online check. */
    onAcked?: (nonce: string, userId: string, name: string) => void;
  } = {};
  /** Where the server's notifications go (the windows and the system); see `notifications.ts`. */
  onNotification?: (notification: NotificationData) => void;
  /** The time zone was sent this run (the server computes reminders in it). */
  private zoneSent = false;
  private api: ServerApi | null = null;
  private target: Target | null = null;
  private hubLink: HubLink | null = null;
  private hubStarting: Promise<void> | null = null;
  private hubTimer: ReturnType<typeof setTimeout> | null = null;
  /** Presence, the online check and notifications from the server (data goes by the hub). */
  private signal: SyncClient | null = null;
  private signalStatus: SyncStatus = { state: 'stopped' };
  private hubStatus: HubSyncStatus | null = null;
  /** Start syncing was just asked: sync once the hub has the server, even in manual mode. */
  private meetOnLink = false;
  private hubStatusTimer: ReturnType<typeof setTimeout> | null = null;
  /** Bumped per status request: an older answer arriving late is dropped. */
  private hubStatusAsked = 0;
  private syncing: Promise<Result> | null = null;
  private syncError: string | null = null;
  private socket: WebSocket | null = null;
  private lastHeard = 0;
  private watchdog: ReturnType<typeof setInterval> | null = null;
  private status: SyncStatus = { state: 'stopped' };
  private lastSyncedAt: number | null = null;
  private emitTimer: ReturnType<typeof setTimeout> | null = null;
  /**
   * Attachments to send and fetch, in order (`TransferQueue`): this app's changes go first, a
   * file being opened next, then the rest oldest first, one upload and two downloads at a time.
   */
  readonly transfers = new TransferQueue({
    run: (request, context) => this.transfer(request, context),
    concurrency: { up: 1, down: 2 },
    ready: (request) =>
      request.direction === 'down' ||
      (this.status.state === 'live' && this.deps.store.outboxCount() === 0),
    onChange: () => this.emitSoon(),
  });
  /** What each queued upload is (its type goes with it). */
  private readonly uploads = new Map<string, { id: string; name: string; mime: string }>();
  /** The session token: with the keyring, or in memory for this run (`secrets.ts`). */
  private readonly tokenSlot: SecretSlot;
  /** This computer's device secret for encrypted teamspaces (`deviceSecret()`). */
  private readonly deviceSlot: SecretSlot;
  /** The servers signed in to before (`servers.ts`). */
  readonly servers: SavedServers;
  /** SSH tunnels to servers joined with an invite code (`tunnels.ts`). */
  readonly tunnels: ServerTunnels;

  constructor(private readonly deps: SyncDeps) {
    this.servers = new SavedServers(deps.store, safeStorage, () => secretPolicy(safeStorage));
    this.tunnels = new ServerTunnels(this.servers, () => this.emit());
    this.tokenSlot = new SecretSlot({
      keyring: safeStorage,
      policy: () => secretPolicy(safeStorage),
      load: () => deps.store.getSetting<StoredSecret>(TOKEN),
      save: (stored) =>
        stored ? deps.store.setSetting(TOKEN, stored) : deps.store.deleteSetting(TOKEN),
    });
    this.deviceSlot = new SecretSlot({
      keyring: safeStorage,
      policy: () => secretPolicy(safeStorage),
      load: () => deps.store.getSetting<StoredSecret>(E2E_DEVICE),
      save: (stored) =>
        stored ? deps.store.setSetting(E2E_DEVICE, stored) : deps.store.deleteSetting(E2E_DEVICE),
    });
    deps.manager.onUpdate((_docId, _update, origin) => {
      if (origin === SYNC_ORIGIN || !this.client) return;
      this.client.flush();
      this.emitSoon();
    });
  }

  // --- Stored state ------------------------------------------------------------------

  private get config(): SyncConfig | null {
    return this.deps.store.getSetting<SyncConfig>(CONFIG) ?? null;
  }

  private get account(): StoredAccount | null {
    return this.deps.store.getSetting<StoredAccount>(ACCOUNT) ?? null;
  }

  /** Syncing is paused (see `pause`). */
  get paused(): boolean {
    return !!this.config && this.deps.store.getSetting<boolean>(PAUSED) === true;
  }

  /** Null if signed out, or the keyring changed (another login, a reinstall): sign in again. */
  private get token(): string | null {
    return this.tokenSlot.get();
  }

  /** Why the account's server can't have the token (plain HTTP to another computer), or null. */
  private get insecure(): string | null {
    const account = this.account;
    return account ? credentialUrlProblem(account.server) : null;
  }

  // --- The account while syncing ---------------------------------------------------------

  /**
   * Who is using the app while a workspace syncs: the account (its id is the person's id
   * in the workspace's members doc, person properties and "created by").
   */
  syncedUser(): { id: string; name: string } | null {
    const account = this.account;
    return this.config && account ? { id: account.id, name: account.name } : null;
  }

  /** Tell the server where this person is: their reminders fire at 9:00 there. */
  /** The workspace's name and owner, kept with its saved server (once a run). */
  private workspaceNoted = false;
  private async noteWorkspace() {
    const config = this.config;
    const account = this.account;
    const token = this.token;
    if (this.workspaceNoted || !config || !account || !token) return;
    this.workspaceNoted = true;
    const found = await new ServerApi(account.server, token)
      .workspaces()
      .then((list) => list.find((w) => w.id === config.workspaceId) ?? null)
      .catch(() => null);
    if (!found) {
      this.workspaceNoted = false;
      return;
    }
    this.rememberWorkspace(account.server, { name: found.name, owner: found.owner ?? null });
  }

  /** Keep a workspace's name and owner with the saved server it's on. */
  private rememberWorkspace(url: string, workspace: ServerWorkspace) {
    const saved = this.servers.list().find((s) => s.url === url);
    if (!saved) return;
    const before = saved.workspace;
    if (before?.name === workspace.name && before.owner === workspace.owner) return;
    // An older server says no owner: keep the one the invite code gave.
    this.servers.update(saved.id, {
      workspace: { name: workspace.name, owner: workspace.owner ?? before?.owner ?? null },
    });
    this.emitSoon();
  }

  private async sendTimeZone() {
    if (this.zoneSent) return;
    this.zoneSent = true;
    const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    const result = await this.team({ method: 'PATCH', path: 'me', body: { timeZone } });
    if ('error' in result) this.zoneSent = false;
  }

  /**
   * Connect this person's account to one of the workspace's apps with the browser (the
   * server's built-in client, back through a loopback listener here): who signed in.
   */
  async connectedSignIn(workspaceId: string, pluginId: string): Promise<Result<ConnectedSignIn>> {
    const config = this.config;
    const account = this.account;
    const token = this.token;
    if (!config || !account || !token) return { error: 'Sync this workspace with a server first.' };
    if (workspaceId !== config.workspaceId) return { error: 'That workspace isn’t open here.' };
    const api = new ServerApi(account.server, token);
    try {
      const ok = await connectedSignIn(
        {
          call: (method, path, body) =>
            api.call<unknown>(method, `/api/workspaces/${config.workspaceId}/${path}`, body),
          openExternal: this.deps.openExternal,
        },
        pluginId,
      );
      return { ok };
    } catch (error) {
      return { error: message(error) };
    }
  }

  /**
   * A team API call (members, invites, groups, `me`, the server's `config` and Unsplash
   * covers) for the renderer, with our token.
   */
  async team(request: TeamRequest): Promise<Result<unknown>> {
    const config = this.config;
    const account = this.account;
    const token = this.token;
    if (!config || !account || !token) return { error: 'Sync this workspace with a server first.' };
    const path =
      request.path === 'me' || request.path.startsWith('me/') || request.path === 'config'
        ? `/api/auth/${request.path}`
        : request.path.startsWith('unsplash/') ||
            request.path.startsWith('agents/connections') ||
            request.path === 'devices' ||
            request.path.startsWith('devices/')
          ? `/api/${request.path}`
          : `/api/workspaces/${config.workspaceId}/${request.path}`;
    try {
      const ok = await new ServerApi(account.server, token).call<unknown>(
        request.method,
        path,
        request.body,
      );
      // A new name shows in the sync status (and as this person, see `syncedUser`).
      const user = (ok as { user?: { name?: unknown } } | undefined)?.user;
      if (request.path === 'me' && request.method === 'PATCH' && typeof user?.name === 'string') {
        this.deps.store.setSetting(ACCOUNT, {
          ...account,
          name: user.name,
        } satisfies StoredAccount);
        this.emit();
      }
      return { ok };
    } catch (error) {
      return { error: message(error) };
    }
  }

  // --- Status ------------------------------------------------------------------------

  info(): SyncInfo {
    const { store } = this.deps;
    const config = this.config;
    const account = this.account;
    const viaHub = !!config && hubEnabled();
    // Through the hub: the server connection is the signal one; what waits is what isn't on
    // the hub yet plus what the hub hasn't sent.
    const s = viaHub ? this.signalStatus : this.status;
    // A server saved before addresses were checked: nothing is sent to it.
    const insecure = config ? this.insecure : null;
    const state: SyncInfo['state'] = !config
      ? 'off'
      : this.paused
        ? 'paused'
        : insecure
          ? 'error'
          : !this.token
            ? 'unauthorized'
            : s.state;
    const pending = config
      ? store.outboxCount() + (viaHub ? (this.hubStatus?.pending ?? 0) : 0)
      : 0;
    if (viaHub) this.lastSyncedAt = this.hubStatus?.lastSyncedAt ?? null;
    else if (state === 'live' && pending === 0) this.lastSyncedAt = Date.now();
    return {
      // Signed in, but the token is gone (it lasted the last run only): sign in again.
      mode: config && account ? 'on' : account && this.token ? 'account' : 'off',
      server: account?.server ?? null,
      account: account ? { email: account.email, name: account.name } : null,
      workspace: config ? { id: config.workspaceId, name: config.workspaceName } : null,
      state,
      reason: this.paused
        ? null
        : insecure
          ? insecure
          : s.state === 'offline' || s.state === 'unauthorized' || s.state === 'error'
            ? s.reason
            : config && !this.token
              ? 'Sign in again to keep syncing.'
              : this.syncError,
      retryAt: s.state === 'offline' ? s.retryAt : null,
      pending,
      files: config ? store.unsyncedFileCount() : 0,
      transfers: config
        ? mergeTransfers(this.transferSnapshot(), viaHub ? this.hubStatus?.transfers : undefined)
        : undefined,
      lastSyncedAt: this.lastSyncedAt,
      secureStorage: secretPolicy(safeStorage).persist,
      manual: viaHub && !syncAuto(),
      // Online, not "Synced" while the hub is still syncing with the server, or this app
      // hasn't yet got all the hub has (a large first sync arrives over a while). Offline
      // says so instead.
      syncing:
        this.syncing !== null ||
        (viaHub && state === 'live' && (!!this.hubStatus?.syncing || this.hubBehind())),
      scopes: config ? (store.getSetting<SyncScope[]>(SYNC_ACCESS) ?? null) : null,
      // Encrypted teamspaces go through the hub (null: this computer can't open them).
      e2e: viaHub ? (this.hubStatus?.e2e ?? null) : null,
      servers: this.savedServers(),
    };
  }

  /** The saved servers, the current one first. */
  private savedServers(): SavedServerInfo[] {
    const current = this.account?.server ?? null;
    return this.servers
      .list()
      .map((server) => ({
        id: server.id,
        url: server.url,
        // The current one's name is known even before the server said whose it is.
        workspace:
          server.workspace ??
          (server.url === current && this.config
            ? { name: this.config.workspaceName, owner: null }
            : null),
        account: server.account ? { email: server.account.email, name: server.account.name } : null,
        current: server.url === current,
        signedIn:
          server.url === current ? !!this.token : this.servers.secret(server.id, 'token') !== null,
        remote: server.remote
          ? {
              host: server.remote.host,
              port: server.remote.port,
              username: server.remote.username,
              project: server.remote.project,
            }
          : null,
        ssh: server.ssh
          ? {
              host: server.ssh.host,
              port: server.ssh.port,
              relay: server.ssh.relay?.host ?? null,
              ...(this.tunnels.state(server.id) ?? { state: 'offline' as const, error: null }),
            }
          : null,
      }))
      .sort((a, b) => Number(b.current) - Number(a.current));
  }

  /** Tell the windows (a saved server's SSH access changed). */
  refresh() {
    this.emit();
  }

  private emit() {
    if (this.emitTimer) clearTimeout(this.emitTimer);
    this.emitTimer = null;
    this.deps.broadcast(this.info());
  }

  /** Coalesce bursts (typing) into one status update. */
  private emitSoon() {
    this.emitTimer ??= setTimeout(() => this.emit(), 300);
  }

  // --- Lifecycle ---------------------------------------------------------------------

  /** At startup: resume syncing if a workspace is set up. */
  start() {
    // A token saved without a secure keyring moves off disk now (kept for this run).
    void this.token;
    // Signed in before servers were saved: this one is the first.
    const account = this.account;
    if (account && !this.servers.byUrl(account.server))
      this.servers.remember(account.server, account);
    // A server reached over SSH: its local address is open before anything connects to it.
    if (account && this.servers.byUrl(account.server)?.ssh) {
      void this.tunnels.ensure(account.server).finally(() => {
        if (this.config || hubEnabled()) this.connect();
        this.emit();
      });
      return;
    }
    if (this.config || hubEnabled()) this.connect();
    this.emit();
  }

  stop() {
    this.client?.stop();
    this.client = null;
    this.target = null;
    this.signal?.stop();
    this.signal = null;
    this.signalStatus = { state: 'stopped' };
    if (this.hubStatusTimer) clearTimeout(this.hubStatusTimer);
    this.hubStatusTimer = null;
    if (this.hubTimer) clearTimeout(this.hubTimer);
    this.hubTimer = null;
    if (this.watchdog) clearInterval(this.watchdog);
    this.watchdog = null;
    // Another server or workspace may come next: what was queued for this one is dropped
    // (uploads are queued again from the database once connected).
    this.transfers.cancel();
    this.uploads.clear();
    this.workspaceNoted = false;
    this.status = { state: 'stopped' };
  }

  retryNow() {
    this.client?.retryNow();
    this.signal?.retryNow();
    this.transfers.retryNow();
  }

  /**
   * (Re)connect: through the hub (and a signal connection to the server, if the workspace is
   * on one), or straight to the server with the hub off.
   */
  private connect() {
    if (this.config && !hubEnabled()) {
      if (!this.paused) return this.connectServer();
      // Paused: changes wait in the outbox.
      this.stop();
      this.deps.manager.setOutbox(true);
      return;
    }
    this.stop();
    // Queue changes from now on: the hub may take a moment to start.
    this.deps.manager.setOutbox(true);
    void this.startHub();
    // Paused: the hub still serves this computer's apps, but doesn't reach the server.
    if (this.config && !this.paused) this.openSignal();
  }

  /**
   * Pause syncing: still signed in, the workspace kept, but nothing goes to or comes from the
   * server (changes wait on this computer) until `resume`. Kept across restarts.
   */
  async pause(): Promise<Result> {
    const config = this.config;
    if (!config) return { error: 'This workspace isn’t on a server.' };
    this.deps.store.setSetting(PAUSED, true);
    // The hub stops reaching the server too.
    await this.unlinkHub();
    this.connect();
    this.emit();
    return { ok: true };
  }

  resume(): Result {
    if (!this.config) return { error: 'This workspace isn’t on a server.' };
    this.deps.store.deleteSetting(PAUSED);
    this.connect();
    this.emit();
    return { ok: true };
  }

  private connectServer() {
    const config = this.config;
    const account = this.account;
    const token = this.token;
    this.stop();
    if (!config || !account || !token) return;
    const api = new ServerApi(account.server, token);
    this.open({
      kind: 'server',
      workspaceId: config.workspaceId,
      deviceId: config.deviceId,
      api: () => api,
      url: () => api.syncUrl(config.workspaceId),
      token: () => token,
    });
  }

  // --- The local hub -----------------------------------------------------------------

  /**
   * Sync this workspace with the local hub (a workspace that isn't on a server): the other
   * Workspace apps on this computer see it there. The first time, all of it goes up.
   */
  private startHub(): Promise<void> {
    if (!hubEnabled()) return Promise.resolve();
    this.hubStarting ??= (async () => {
      try {
        const link = await connectHub();
        if (this.target) return;
        this.hubLink = link;
        const { store, manager } = this.deps;
        const config = this.config;
        let workspace = store.getSetting<HubWorkspace>(HUB_WORKSPACE);
        // A workspace on a server has the server's id on the hub too.
        if (!workspace || (config && workspace.workspaceId !== config.workspaceId)) {
          workspace = {
            workspaceId: config?.workspaceId ?? randomUUID(),
            deviceId: randomUUID(),
            uploaded: false,
          };
        }
        if (!workspace.uploaded) {
          store.outboxClear();
          store.clearSyncedFiles();
          store.setSetting(SYNC_CURSOR, 0);
          manager.setOutbox(true);
          manager.queueFullState();
          workspace = { ...workspace, uploaded: true };
          store.setSetting(HUB_WORKSPACE, workspace);
        } else {
          manager.setOutbox(true);
        }
        const { workspaceId, deviceId } = workspace;
        // Named for the other apps here (the calendar lists the hub's workspaces).
        await hubRequest(link, 'POST', '/hub/workspaces', {
          id: workspaceId,
          name: config?.workspaceName ?? '',
        }).catch((error: unknown) => console.warn('hub:', message(error)));
        if (this.target) return;
        this.open({
          kind: 'hub',
          workspaceId,
          deviceId,
          api: () => new ServerApi(this.hubLink!.baseUrl, this.hubLink!.token),
          url: () => `${this.hubLink!.baseUrl.replace(/^http/, 'ws')}/api/sync/${workspaceId}`,
          token: () => this.hubLink!.token,
        });
      } catch (error) {
        console.warn('hub:', message(error));
        this.hubTimer ??= setTimeout(() => {
          this.hubTimer = null;
          void this.startHub();
        }, HUB_RETRY_MS);
      } finally {
        this.hubStarting = null;
      }
    })();
    return this.hubStarting;
  }

  /** The hub went away (it crashed, or was replaced): find or start one for the next retry. */
  private reviveHub() {
    if (this.target?.kind !== 'hub' || this.hubStarting) return;
    this.hubStarting = connectHub()
      .then((link) => {
        this.hubLink = link;
      })
      .catch((error: unknown) => console.warn('hub:', message(error)))
      .finally(() => (this.hubStarting = null));
  }

  /** Whether this app hasn't yet applied all the hub had when it last said. */
  private hubBehind(): boolean {
    const latest = this.hubStatus?.latest ?? 0;
    return (this.deps.store.getSetting<number>(SYNC_CURSOR) ?? 0) < latest;
  }

  /** Give the hub the server and the token; the first time, sync at once (both sides meet). */
  /**
   * This computer's device secret for encrypted teamspaces, made the first time (any 64
   * random bytes make a device): the hub seals with it. Only with a keyring to keep it:
   * without one it would be a new device every run, waiting each time for a teammate's.
   */
  private deviceSecret(): string | null {
    let secret = this.deviceSlot.get();
    if (!secret) {
      secret = randomBytes(64).toString('base64');
      this.deviceSlot.set(secret);
    }
    return this.deviceSlot.sessionOnly ? null : secret;
  }

  private async linkUpstream(): Promise<void> {
    const config = this.config;
    const account = this.account;
    const token = this.token;
    const link = this.hubLink;
    if (!config || !account || !token || !link || this.target?.kind !== 'hub') return;
    if (this.insecure || this.paused) return;
    try {
      this.hubStatus = await hubRequest<HubSyncStatus>(
        link,
        'POST',
        `/hub/upstream/${config.workspaceId}`,
        {
          server: account.server,
          token,
          deviceId: config.deviceId,
          ...this.e2eDevice(),
        },
      );
      this.emit();
      const meet = this.meetOnLink;
      this.meetOnLink = false;
      if (syncAuto()) this.refreshHubStatus(500);
      // Manual: the first time, or just after Start syncing (the hub may have this workspace
      // from syncing it before, as when switching back to a saved server).
      else if (meet || this.hubStatus.lastSyncedAt === null) void this.syncNow();
    } catch (error) {
      console.warn('hub: linking the server failed:', message(error));
    }
  }

  private e2eDevice(): { deviceSecret: string; deviceName: string } | Record<string, never> {
    const deviceSecret = this.deviceSecret();
    return deviceSecret ? { deviceSecret, deviceName: hostname().slice(0, 100) } : {};
  }

  /** Ask the hub how syncing with the server stands (soon, not on every keystroke). */
  private refreshHubStatus(delay = 300) {
    const config = this.config;
    if (!config || this.target?.kind !== 'hub' || this.hubStatusTimer) return;
    this.hubStatusTimer = setTimeout(() => {
      this.hubStatusTimer = null;
      const link = this.hubLink;
      if (!link) return;
      const asked = ++this.hubStatusAsked;
      hubRequest<HubSyncStatus>(link, 'GET', `/hub/status/${config.workspaceId}`)
        .then((status) => {
          if (asked !== this.hubStatusAsked) return;
          this.hubStatus = status;
          this.emit();
          // Auto mode: the hub syncs on its own; follow it until it has.
          if (syncAuto() && (status.pending > 0 || status.syncing)) this.refreshHubStatus(500);
          // Files moving between the hub and the server (or Sync now running): show how far.
          else if (this.syncing || transfersBusy(status.transfers)) this.refreshHubStatus(1000);
        })
        .catch(() => {});
    }, delay);
  }

  /**
   * Sync now: what this app hasn't given the hub yet goes first, then the hub syncs with the
   * server (both ways, attachments included). One at a time.
   */
  syncNow(): Promise<Result> {
    const config = this.config;
    if (!config) return Promise.resolve({ error: 'This workspace isn’t on a server.' });
    if (this.paused) return Promise.resolve({ error: 'Syncing is paused. Resume it first.' });
    if (!hubEnabled()) {
      this.retryNow();
      return Promise.resolve({ ok: true });
    }
    this.syncing ??= (async (): Promise<Result> => {
      this.emit();
      try {
        const link = this.hubLink;
        if (!link || this.target?.kind !== 'hub') {
          throw new Error('This computer’s hub isn’t running; try again in a moment.');
        }
        // This app's own changes and attachments reach the hub first.
        this.client?.flush();
        const start = Date.now();
        while (this.deps.store.outboxCount() > 0 && Date.now() - start < 15_000) {
          await new Promise((resolve) => setTimeout(resolve, 50));
        }
        await this.uploadsSent();
        // How the hub's own uploads go, while it syncs.
        this.refreshHubStatus(1000);
        const response = await fetch(`${link.baseUrl}/hub/sync/${config.workspaceId}`, {
          method: 'POST',
          headers: { authorization: `Bearer ${link.token}` },
          signal: AbortSignal.timeout(15 * 60_000),
        });
        const body = (await response.json().catch(() => ({}))) as HubSyncStatus & {
          message?: string;
        };
        if (!response.ok) throw new Error(body.message ?? `The hub answered ${response.status}.`);
        // Newer than any status asked for before.
        this.hubStatusAsked++;
        this.hubStatus = body;
        this.syncError = null;
        return { ok: true };
      } catch (error) {
        this.syncError = message(error);
        return { error: this.syncError };
      } finally {
        this.syncing = null;
        this.refreshHubStatus(0);
        this.emit();
      }
    })();
    return this.syncing;
  }

  /** Presence, the online check and notifications, live from the server (no docs). */
  private openSignal() {
    const config = this.config;
    const account = this.account;
    const token = this.token;
    if (!config || !account || !token) return;
    const api = new ServerApi(account.server, token);
    const client = new SyncClient({
      mode: 'signal',
      store: NO_DOCS,
      deviceId: config.deviceId,
      connect: (handlers) => {
        const url = api.syncUrl(config.workspaceId);
        const insecure = credentialUrlProblem(url);
        if (insecure) return refuse(handlers, insecure);
        const ws = new WebSocket(url, {
          headers: { authorization: `Bearer ${token}` },
          handshakeTimeout: 15_000,
        });
        ws.binaryType = 'nodebuffer';
        ws.on('open', () => handlers.onOpen());
        ws.on('message', (data) => handlers.onMessage(data as Buffer));
        ws.on('close', (code, reason) => handlers.onClose(code, reason.toString()));
        ws.on('error', () => {});
        return { send: (data) => ws.send(data), close: () => ws.close() };
      },
      onError: (error) => console.warn('sync (signal):', message(error)),
      onAwareness: (docId, update) => this.presence.onAwareness?.(docId, update),
      onPresenceRejoin: () => this.presence.onRejoin?.(),
      onPinged: (ping) => this.presence.onPinged?.(ping),
      onAcked: (nonce, userId, name) => this.presence.onAcked?.(nonce, userId, name),
      onNotify: (payload) => {
        const notification = parseNotification(payload);
        if (notification) this.onNotification?.(notification);
      },
    });
    for (const docId of this.presenceDocs) client.presence.watch(docId);
    client.onStatus((status) => {
      this.signalStatus = status;
      if (status.state === 'live') {
        void this.sendTimeZone();
        void this.noteWorkspace();
      }
      this.emit();
    });
    this.signal = client;
    client.start();
  }

  /** Where presence goes: the server's people (signal), or this computer's apps (hub). */
  private presenceClient(): SyncClient | null {
    return this.signal ?? this.client;
  }

  /**
   * AI apps on this computer (through the stdio bridge): whether the hub lets them in, and
   * the workspace they use (this database's on the hub). Null without a hub.
   */
  async localAgents(enabled?: boolean): Promise<LocalAgents | null> {
    const workspace = this.deps.store.getSetting<HubWorkspace>(HUB_WORKSPACE);
    const link = this.hubLink;
    if (!workspace || !link) return null;
    type Answer = { enabled: boolean; clients: AgentClient[] };
    const answer =
      enabled === undefined
        ? await hubRequest<Answer>(link, 'GET', '/hub/agents')
        : await hubRequest<Answer>(link, 'POST', '/hub/agents', { enabled });
    return {
      enabled: answer.enabled,
      workspaceId: workspace.workspaceId,
      // The apps set up for this workspace; the hub decides what each may do.
      clients: (answer.clients ?? [])
        .filter((c) => c.workspaceId === workspace.workspaceId)
        .map(({ id, name, access }): LocalAgentClient => ({ id, name, access })),
    };
  }

  /** Set an AI app up for this workspace, change what it may do, or remove it. */
  async changeLocalAgent(change: LocalAgentChange): Promise<LocalAgents | null> {
    const workspace = this.deps.store.getSetting<HubWorkspace>(HUB_WORKSPACE);
    const link = this.hubLink;
    if (!workspace || !link) return null;
    if (change.kind === 'add') {
      await hubRequest(link, 'POST', '/hub/agents/clients', {
        name: change.name,
        access: change.access,
        workspaceId: workspace.workspaceId,
      });
    } else if (change.kind === 'access') {
      await hubRequest(link, 'POST', `/hub/agents/clients/${encodeURIComponent(change.id)}`, {
        access: change.access,
      });
    } else {
      await hubRequest(link, 'DELETE', `/hub/agents/clients/${encodeURIComponent(change.id)}`);
    }
    return this.localAgents();
  }

  /** The hub's workspace for this database, and the link (for the other apps and tests). */
  hubWorkspace(): { workspaceId: string; port: number } | null {
    const workspace = this.deps.store.getSetting<HubWorkspace>(HUB_WORKSPACE);
    return this.target?.kind === 'hub' && workspace && this.hubLink
      ? { workspaceId: workspace.workspaceId, port: this.hubLink.port }
      : null;
  }

  private open(target: Target) {
    this.target = target;
    this.api = target.api();
    const local = new LocalSyncStore(this.deps.store, this.deps.manager);
    const client = new SyncClient({
      // The hub seals and opens encrypted teamspaces itself and hands this app plain Yjs, so
      // it may tell the app about them (protocol 9). Straight to a server, this app can't
      // open sealed docs: the server leaves those teamspaces out.
      sealedDocs: target.kind === 'hub',
      store: {
        cursor: () => local.cursor(),
        pending: (limit) => local.pending(limit),
        acknowledge: (ids) => {
          local.acknowledge(ids);
          // "Syncing N changes" counts down as the server stores them (or the hub: what it
          // hasn't sent to the server is counted there).
          this.emitSoon();
          // Files wait for changes: the line may move now.
          this.transfers.kick();
          if (target.kind === 'hub') this.refreshHubStatus();
        },
        applyRemote: (items, cursor) => {
          local.applyRemote(items, cursor);
          // Through the hub: "Syncing…" until this app has what the hub has.
          if (target.kind === 'hub' && this.hubStatus) this.emitSoon();
        },
        // Access (Phase 5): refused changes, docs gained and lost, the scopes held.
        denied: (items) => local.denied(items),
        reset: (docId, state) => local.reset(docId, state),
        applyBackfill: (items) => local.applyBackfill(items),
        revoke: (docIds, scopes) => {
          local.revoke(docIds, scopes);
          if (scopes.length > 0) this.emit();
        },
        setAccess: (scopes) => {
          local.setAccess(scopes);
          // The sidebar's sections follow.
          this.emit();
        },
        knownScopes: () => local.knownScopes(),
        scopeOf: (docId) => local.scopeOf(docId),
      },
      deviceId: target.deviceId,
      connect: (handlers) => {
        // The hub's address and token, as of now (a new hub may have taken over).
        if (target.kind === 'hub') this.api = target.api();
        const insecure = credentialUrlProblem(target.url());
        if (insecure) return refuse(handlers, insecure);
        const ws = new WebSocket(target.url(), {
          headers: { authorization: `Bearer ${target.token()}` },
          maxPayload: 512 * 1024 * 1024,
          handshakeTimeout: 15_000,
        });
        ws.binaryType = 'nodebuffer';
        this.socket = ws;
        this.lastHeard = Date.now();
        const heard = () => (this.lastHeard = Date.now());
        ws.on('open', () => {
          heard();
          handlers.onOpen();
        });
        ws.on('ping', heard);
        ws.on('message', (data) => {
          heard();
          handlers.onMessage(data as Buffer);
        });
        ws.on('close', (code, reason) => {
          if (this.socket === ws) this.socket = null;
          handlers.onClose(code, reason.toString());
        });
        ws.on('error', () => {
          if (target.kind === 'hub') this.reviveHub();
        });
        return { send: (data) => ws.send(data), close: () => ws.close() };
      },
      onServerBehind: () => {
        // The server lost data (restored from an older backup): give it all of ours.
        this.deps.manager.queueFullState();
        this.deps.store.clearSyncedFiles();
        this.client?.flush();
      },
      onError: (error) => console.warn('sync:', message(error)),
      // Presence: others on the docs this device's windows show.
      onAwareness: (docId, update) => this.presence.onAwareness?.(docId, update),
      onPresenceRejoin: () => this.presence.onRejoin?.(),
      onPinged: (ping) => this.presence.onPinged?.(ping),
      onAcked: (nonce, userId, name) => this.presence.onAcked?.(nonce, userId, name),
      onNotify: (payload) => {
        const notification = parseNotification(payload);
        if (notification) this.onNotification?.(notification);
      },
    });
    if (!this.signal) for (const docId of this.presenceDocs) client.presence.watch(docId);
    client.onStatus((status) => {
      this.status = status;
      if (status.state === 'live') {
        this.queueUploads();
        if (target.kind === 'server') {
          void this.sendTimeZone();
          void this.noteWorkspace();
        }
        // A new hub (or a restarted one) needs the server and the token again.
        else void this.linkUpstream();
      }
      this.emit();
    });
    this.client = client;
    client.start();
    // A laptop that slept or a dead NAT entry: the socket looks open but nothing arrives.
    this.watchdog = setInterval(() => {
      if (this.socket?.readyState === WebSocket.OPEN && Date.now() - this.lastHeard > SILENCE_MS) {
        this.socket.terminate();
      }
    }, 15_000);
  }

  // --- Presence ----------------------------------------------------------------------

  watchPresence(docId: string): void {
    this.presenceDocs.add(docId);
    this.presenceClient()?.presence.watch(docId);
  }

  unwatchPresence(docId: string): void {
    this.presenceDocs.delete(docId);
    this.presenceClient()?.presence.unwatch(docId);
  }

  sendPresence(docId: string, update: Uint8Array): void {
    this.presenceClient()?.presence.awareness(docId, update);
  }

  /** Ask who's there for a doc (not while disconnected from the server). */
  ping(docId: string, manual: boolean): PingResult {
    const client = this.presenceClient();
    if (!client || client.state.state !== 'live') return { error: 'offline' };
    return client.presence.ping(docId, manual);
  }

  // --- Setup flows (from Settings → Sync) ----------------------------------------------

  async serverInfo(input: string): Promise<Result<SyncServerInfo>> {
    try {
      const server = normalizeServerUrl(input);
      const info = await new ServerApi(server).info();
      return { ok: { server, ...info } };
    } catch (error) {
      return { error: message(error) };
    }
  }

  async signIn(request: SyncSignIn): Promise<Result> {
    try {
      const server = normalizeServerUrl(request.server);
      const api = new ServerApi(server);
      const device = deviceName();
      const { user, token } =
        request.kind === 'password'
          ? await api.login(request.email, request.password, device)
          : request.kind === 'signup'
            ? await api.signup(
                {
                  email: request.email,
                  name: request.name,
                  password: request.password,
                  invite: request.invite || undefined,
                },
                device,
              )
            : await signInWithBrowser(
                api,
                request.provider,
                device,
                this.deps.openExternal,
                request.invite,
              );
      const previous = this.account;
      // Another server (or another account) means another workspace: start over.
      if (this.config && (previous?.server !== server || previous?.id !== user.id)) {
        await this.unlinkHub();
        this.forgetWorkspace();
      }
      // The server used until now keeps its sign-in, to switch back to.
      const previousToken = this.token;
      if (previous && previous.server !== server && previousToken) {
        const saved = this.servers.remember(previous.server, previous);
        this.servers.setSecret(saved.id, 'token', previousToken);
      }
      this.deps.store.setSetting(ACCOUNT, { ...user, server } satisfies StoredAccount);
      this.tokenSlot.set(token);
      // The current server's sign-in is `sync.token`, not kept twice.
      const saved = this.servers.remember(server, user);
      this.servers.setSecret(saved.id, 'token', null);
      if (this.config) this.connect();
      this.emit();
      return { ok: true };
    } catch (error) {
      return { error: message(error) };
    }
  }

  async workspaces(): Promise<Result<{ id: string; name: string; role: string }[]>> {
    const account = this.account;
    const token = this.token;
    if (!account || !token) return { error: 'Sign in first.' };
    try {
      return { ok: await new ServerApi(account.server, token).workspaces() };
    } catch (error) {
      return { error: message(error) };
    }
  }

  /**
   * Start syncing: upload this workspace to a new server workspace, merge it into an
   * existing one, or replace it with an existing one (this device's data is set aside).
   */
  async enable(request: SyncEnable): Promise<Result> {
    const account = this.account;
    const token = this.token;
    if (!account || !token) return { error: 'Sign in first.' };
    const api = new ServerApi(account.server, token);
    try {
      let workspace: { id: string; name: string };
      let owner: string | null = null;
      if (request.mode === 'upload') {
        workspace = await api.createWorkspace(request.name.trim() || 'Workspace');
        // Theirs: they made it.
        owner = account.name;
      } else {
        const found = (await api.workspaces()).find((w) => w.id === request.workspaceId);
        if (!found) return { error: 'That workspace isn’t available to this account.' };
        workspace = found;
        owner = found.owner ?? null;
      }
      this.rememberWorkspace(account.server, { name: workspace.name, owner });
      const config: SyncConfig = {
        workspaceId: workspace.id,
        workspaceName: workspace.name,
        deviceId: randomUUID(),
      };
      if (request.mode === 'replace') {
        this.stop();
        const { store } = this.deps;
        this.deps.replaceWorkspace({
          [CONFIG]: config,
          [ACCOUNT]: store.getSetting(ACCOUNT),
          [TOKEN]: store.getSetting(TOKEN),
          // The saved servers (and how to reach this one, over SSH) stay.
          [SERVERS]: store.getSetting(SERVERS) ?? null,
          'ui.theme': store.getSetting('ui.theme') ?? null,
          'ui.zoom': store.getSetting('ui.zoom') ?? null,
          'window.bounds': store.getSetting('window.bounds') ?? null,
          // The server's pages arrive by sync: no "Getting started" page.
          'app.onboarded': true,
        });
        return { ok: true };
      }
      const { store, manager } = this.deps;
      store.outboxClear();
      store.clearSyncedFiles();
      store.setSetting(SYNC_CURSOR, 0);
      store.setSetting(CONFIG, config);
      manager.setOutbox(true);
      // Everything this device has goes up (merging with what the server has).
      manager.queueFullState();
      this.meetOnLink = true;
      this.connect();
      this.emit();
      return { ok: true };
    } catch (error) {
      return { error: message(error) };
    }
  }

  /** Stop syncing and sign out; the pages stay on this device. */
  async disable(): Promise<Result> {
    const account = this.account;
    const token = this.token;
    this.stop();
    this.forgetWorkspace();
    if (account && token) {
      // End the session on the server too (best effort: we may be offline).
      await new ServerApi(account.server, token).logout().catch(() => {});
    }
    this.tunnels.stopAll();
    this.deps.store.deleteSetting(ACCOUNT);
    this.tokenSlot.set(null);
    // The device was this account's on that server: the next sign-in makes another.
    this.deviceSlot.set(null);
    // Back on the hub: this database's state goes up again (the cursor was the server's).
    const workspace = this.deps.store.getSetting<HubWorkspace>(HUB_WORKSPACE);
    if (workspace) this.deps.store.setSetting(HUB_WORKSPACE, { ...workspace, uploaded: false });
    void this.startHub();
    this.emit();
    return { ok: true };
  }

  /**
   * Switch to a saved server (null: to one not saved yet, whose address the person types next).
   * This stops syncing the current one, as Stop syncing does (the pages stay on this computer),
   * but keeps its sign-in to switch back to. With the chosen one's sign-in kept, the person then
   * picks a workspace there; else signs in.
   */
  async switchServer(
    id: string | null,
  ): Promise<Result<{ signedIn: boolean; server: string | null }>> {
    const target = id === null ? null : this.servers.find(id);
    if (id !== null && !target) return { error: 'That server isn’t saved here.' };
    const account = this.account;
    if (target && account?.server === target.url) {
      return { ok: { signedIn: !!this.token, server: target.url } };
    }
    const { store } = this.deps;
    if (this.config) {
      await this.unlinkHub();
      this.forgetWorkspace();
      // On the hub on its own, as a new workspace: the hub's copy of the server's (other
      // people's pages, what it may send) isn't this one's any more.
      store.deleteSetting(HUB_WORKSPACE);
    }
    if (account) {
      const saved = this.servers.remember(account.server, account);
      const token = this.token;
      if (token) this.servers.setSecret(saved.id, 'token', token);
    }
    store.deleteSetting(ACCOUNT);
    this.tokenSlot.set(null);
    this.deviceSlot.set(null);
    let signedIn = false;
    // Reached over SSH: its tunnel first (the sign-in is checked through it).
    if (target) await this.tunnels.ensure(target.url);
    this.tunnels.stopOthers(target?.url ?? null);
    const token = target ? this.servers.secret(target.id, 'token') : null;
    if (target?.account && token) {
      // A sign-in the server ended since (signed out everywhere, expired): sign in again.
      const ended = await new ServerApi(target.url, token)
        .workspaces()
        .then(() => false)
        .catch((error: unknown) => error instanceof ApiError && error.status === 401);
      if (ended) {
        this.servers.setSecret(target.id, 'token', null);
      } else {
        store.setSetting(ACCOUNT, {
          ...target.account,
          server: target.url,
        } satisfies StoredAccount);
        this.tokenSlot.set(token);
        this.servers.setSecret(target.id, 'token', null);
        signedIn = true;
      }
    }
    void this.startHub();
    this.emit();
    return { ok: { signedIn, server: target?.url ?? null } };
  }

  /** Forget a saved server (not the one in use): its sign-in ends, and its SSH access goes. */
  async removeServer(
    id: string,
    forgetMachine?: (id: string) => Promise<unknown>,
  ): Promise<Result> {
    const server = this.servers.find(id);
    if (!server) return { ok: true };
    if (server.url === this.account?.server) {
      return { error: 'This is the server in use: switch to another, or stop syncing, first.' };
    }
    await forgetMachine?.(id);
    const token = this.servers.secret(id, 'token');
    if (token) {
      await this.tunnels.ensure(server.url);
      const api = new ServerApi(server.url, token);
      await this.forgetTunnelKey(id, api);
      await api.logout().catch(() => {});
    }
    this.tunnels.stop(id);
    this.servers.remove(id);
    this.emit();
    return { ok: true };
  }

  /**
   * Join a server over SSH with an invite code: check the gateway's host key against the
   * code's, connect with the invite, make the account (or sign in to the one there) and join
   * the workspace, then give the server this computer's own key and use it from now on. The
   * person then picks the workspace to sync, as after signing in.
   */
  async join(request: SyncJoin): Promise<Result<{ workspace: string }>> {
    const code = decodeInviteCode(request.code);
    if (!code) return { error: 'That isn’t an invite code. Copy all of it, starting with wsinv1:' };
    const relay = code.relay
      ? {
          host: code.relay.host,
          port: code.relay.port,
          user: code.relay.user,
          fingerprint: code.relay.fingerprint,
          remotePort: code.relay.remotePort,
        }
      : null;
    const target = {
      host: code.host,
      port: code.port,
      fingerprint: code.fingerprint,
      relay: relay && code.relay ? { ...relay, key: code.relay.key } : null,
    };
    // The same server (its gateway's key) joined before keeps its address here.
    const before = this.servers.list().find((s) => s.ssh?.fingerprint === code.fingerprint);
    if (before) this.tunnels.stop(before.id);
    const tunnel = new SshTunnel(target, { kind: 'invite', token: code.token }, () => this.emit());
    let localPort: number;
    try {
      localPort = await tunnel.listen(before?.ssh?.localPort ?? 0);
    } catch {
      localPort = await tunnel.listen(0);
    }
    const state = await tunnel.waitConnected();
    if (state.state !== 'connected') {
      tunnel.stop();
      return {
        error:
          state.state === 'offline'
            ? state.error
            : `${code.relay?.host ?? code.host} doesn’t answer.`,
      };
    }
    const server = `http://127.0.0.1:${localPort}`;
    const fail = (error: string) => {
      tunnel.stop();
      return { error };
    };
    const signedUp = await this.signIn({
      kind: 'signup',
      server,
      email: code.email,
      name: request.name,
      password: request.password,
      invite: code.token,
    });
    if ('error' in signedUp) {
      // An account there already: its password signs in, and the invite is accepted.
      const signedIn = await this.signIn({
        kind: 'password',
        server,
        email: code.email,
        password: request.password,
      });
      if ('error' in signedIn) return fail(signedUp.error);
      try {
        await new ServerApi(server, this.token).call(
          'POST',
          `/api/invites/${code.token}/accept`,
          {},
        );
      } catch (error) {
        return fail(message(error));
      }
    }
    const pair = newSshKeyPair('workspace-desktop');
    try {
      await new ServerApi(server, this.token).call('POST', '/api/ssh/keys', {
        publicKey: pair.public,
        label: deviceName(),
      });
    } catch (error) {
      return fail(`The server didn’t take this computer’s key: ${message(error)}`);
    }
    const saved = this.servers.remember(server, this.account);
    this.servers.update(saved.id, {
      ssh: { host: code.host, port: code.port, fingerprint: code.fingerprint, localPort, relay },
      // Whose workspace this is, as the invite code says (the server confirms once synced).
      workspace: code.workspace ? { name: code.workspace, owner: code.owner ?? null } : null,
    });
    this.servers.setSecret(saved.id, 'tunnelKey', pair.private);
    this.servers.setSecret(saved.id, 'relayKey', code.relay?.key ?? null);
    this.tunnels.adopt(saved.id, tunnel);
    this.tunnels.stopOthers(server);
    tunnel.reconnectWith({ kind: 'key', privateKey: pair.private });
    this.emit();
    return { ok: { workspace: code.workspace } };
  }

  /** Take this computer's key for a saved server's gateway off that server (best effort). */
  private async forgetTunnelKey(id: string, api: ServerApi) {
    const key = this.servers.secret(id, 'tunnelKey');
    if (!key) return;
    const parsed = ssh2.utils.parseKey(key);
    if (parsed instanceof Error) return;
    const blob = (Array.isArray(parsed) ? parsed[0]! : parsed).getPublicSSH().toString('base64');
    try {
      const { keys } = await api.call<{ keys: { id: string; publicKey: string }[] }>(
        'GET',
        '/api/ssh/keys',
      );
      const mine = keys.find((k) => k.publicKey.endsWith(` ${blob}`));
      if (mine) await api.call('DELETE', `/api/ssh/keys/${mine.id}`);
    } catch {
      // Offline: it stays there until removed in Settings on another device.
    }
  }

  /** The hub stops syncing this workspace with its server (the sign-in stays valid). */
  private async unlinkHub() {
    const config = this.config;
    const link = this.hubLink;
    if (!config || !hubEnabled() || !link) return;
    await hubRequest(link, 'DELETE', `/hub/upstream/${config.workspaceId}`).catch(
      (error: unknown) => console.warn('hub: unlinking the server failed:', message(error)),
    );
  }

  private forgetWorkspace() {
    const { store, manager } = this.deps;
    this.stop();
    manager.setOutbox(false);
    store.outboxClear();
    store.clearSyncedFiles();
    store.deleteSetting(CONFIG);
    store.deleteSetting(SYNC_CURSOR);
    store.deleteSetting(PAUSED);
  }

  // --- Attachments ---------------------------------------------------------------------

  /** A new attachment was stored: queue its upload. */
  fileAdded() {
    if (this.target) this.queueUploads();
    this.emitSoon();
  }

  /** Queue every attachment the server doesn't have yet, oldest first. */
  private queueUploads(): Promise<unknown>[] {
    const target = this.target;
    if (!target) return [];
    const outcomes = this.deps.store.unsyncedFiles().map((file) => {
      this.uploads.set(file.id, { id: file.id, name: file.name, mime: file.mime });
      return this.transfers.add({
        key: file.id,
        direction: 'up',
        name: file.name,
        size: file.size,
        group: target.workspaceId,
      });
    });
    this.transfers.kick();
    return outcomes;
  }

  /**
   * Sync now: every waiting attachment is tried once more, and this waits until each has gone
   * or failed (a failed one keeps its place and tries again later).
   */
  private async uploadsSent(): Promise<void> {
    const target = this.target;
    if (!target) return;
    this.queueUploads();
    this.transfers.retryNow();
    const start = Date.now();
    while (Date.now() - start < 30 * 60_000) {
      const now = this.transfers.snapshot(target.workspaceId);
      const up = (view: { direction: string }) => view.direction === 'up';
      const retrying = now.retrying.filter(up).length;
      if (!now.active.some(up) && now.queued.up <= retrying) return;
      // Changes still going: the files wait for them (and Sync now doesn't wait forever).
      if (!now.active.some(up) && this.deps.store.outboxCount() > 0) return;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }

  /** Send or fetch one attachment (the queue decides when). */
  private async transfer(request: TransferRequest, context: TransferContext): Promise<void> {
    const target = this.target;
    const api = this.api;
    if (!target || !api || target.workspaceId !== request.group) {
      throw new Error('Not connected to this workspace’s server.');
    }
    const id = request.key;
    if (request.direction === 'down') {
      const file = await api.getFile(target.workspaceId, id, {
        signal: context.signal,
        onProgress: (done, size) => context.progress(done, size),
        onName: (name) => context.describe(name),
      });
      // A page can arrive before its attachment does (the other device uploads it right
      // after the edit): the queue asks again after a little while.
      if (!file) throw new Error('Not on the server yet.');
      if (!this.deps.files.importAs(id, file.bytes, file.name, file.mime)) {
        throw new TransferRefused('The file couldn’t be stored on this computer.');
      }
      this.deps.store.markFileSynced(id);
      return;
    }
    const file = this.uploads.get(id);
    const path = this.deps.files.resolve(id);
    if (!file || !path) throw new TransferRefused('The file isn’t on this computer any more.');
    try {
      if (!(await api.hasFile(target.workspaceId, id))) {
        await api.putFile(target.workspaceId, file, path, {
          signal: context.signal,
          onProgress: (done) => context.progress(done),
        });
      }
    } catch (error) {
      // Too large for this server: it never will be; don't retry forever.
      if (!(error instanceof ApiError && error.status === 413)) throw error;
      console.warn(`sync: ${file.name} is too large for the server`);
      this.deps.store.markFileSynced(id);
      this.uploads.delete(id);
      throw new TransferRefused(`${file.name} is too large for the server.`);
    }
    this.deps.store.markFileSynced(id);
    this.uploads.delete(id);
  }

  /** Fetch an attachment this device doesn't have (made on another device): first in line. */
  async fetchFile(id: string): Promise<boolean> {
    const target = this.target;
    if (!target || !this.api) return false;
    const outcome = await this.transfers.add({
      key: id,
      direction: 'down',
      name: 'Attachment',
      size: null,
      priority: 0,
      maxAttempts: FILE_WAITS_MS.length,
      waits: FILE_WAITS_MS,
      group: target.workspaceId,
    });
    return outcome.ok;
  }

  /** What's moving and what's waiting, for Settings. */
  transferSnapshot(): TransferSnapshot {
    return this.transfers.snapshot(this.target?.workspaceId);
  }
}
