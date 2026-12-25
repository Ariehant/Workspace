import type { ImportIssue } from '@workspace/importers/report';
/** IPC channel names shared by the main process and the preload script. */
export const IPC = {
  docOpen: 'doc:open',
  docPush: 'doc:push',
  docClose: 'doc:close',
  /** main -> renderer: an update made elsewhere. */
  docUpdate: 'doc:update',
  presenceJoin: 'presence:join',
  presenceLeave: 'presence:leave',
  presenceSend: 'presence:send',
  /** main -> renderer: others' presence on a doc. */
  presenceUpdate: 'presence:update',
  /** main -> renderer: sync reconnected; announce again. */
  presenceRejoin: 'presence:rejoin',
  /** renderer -> main: ask who's there for a doc (the online check). */
  presencePing: 'presence:ping',
  /** main -> renderer: someone answered; someone asked. */
  presenceAcked: 'presence:acked',
  presencePinged: 'presence:pinged',
  /** main -> renderer: a notification from the server. */
  notification: 'notification:new',
  /** main -> renderer: a system notification was clicked (open what it's about). */
  notificationOpen: 'notification:open',
  settingsGet: 'settings:get',
  settingsSet: 'settings:set',
  search: 'search:query',
  pageLocate: 'page:locate',
  user: 'app:user',
  themeSet: 'theme:set',
  zoomGet: 'zoom:get',
  zoomSet: 'zoom:set',
  /** main -> renderer: the zoom changed (in any window). */
  zoomChanged: 'zoom:changed',
  appVersion: 'app:version',
  updateGet: 'update:get',
  updateCheck: 'update:check',
  updateInstall: 'update:install',
  updateSetAuto: 'update:set-auto',
  /** main -> renderer: an update's progress. */
  updateChanged: 'update:changed',
  windowOpen: 'window:open',
  fileImport: 'file:import',
  fileOpen: 'file:open',
  linkPreview: 'link:preview',
  linkedPick: 'linked:pick',
  linkedStatus: 'linked:status',
  linkedOpen: 'linked:open',
  linkedReveal: 'linked:reveal',
  linkedFolders: 'linked:folders',
  linkedFolderChoose: 'linked:folder-choose',
  linkedFolderForget: 'linked:folder-forget',
  /** renderer -> main, sync: this run's key for linked previews. */
  linkedPreviewKey: 'linked:preview-key',
  backlinks: 'links:backlinks',
  remindersUpcoming: 'reminders:upcoming',
  eventsUpcoming: 'events:upcoming',
  tasksMine: 'tasks:mine',
  syncedPlaces: 'links:synced',
  historyList: 'history:list',
  historyGet: 'history:get',
  historySnapshot: 'history:snapshot',
  /** main -> renderer: a menu command. */
  command: 'app:command',
  /** main -> renderer: show this page (and block), e.g. from a link or notification. */
  navigate: 'app:navigate',
  ready: 'app:ready',
  exportStart: 'export:start',
  exportCancel: 'export:cancel',
  /** main -> renderer: how an export is going. */
  exportStatus: 'export:status',
  /** main -> renderer: render these Mermaid diagrams to SVG (for HTML exports). */
  exportMermaid: 'export:mermaid',
  exportMermaidResult: 'export:mermaid-result',
  backupRestore: 'backup:restore',
  importStart: 'import:start',
  importCancel: 'import:cancel',
  /** What a Notion integration's token can see (`NotionCheck`). */
  importNotionCheck: 'import:notion-check',
  /** Move a Notion workspace across with that token. */
  importNotionStart: 'import:notion-start',
  /** main -> renderer: how an import is going, and its report. */
  importStatus: 'import:status',
  /** print window -> main: the page is rendered, print it. */
  printReady: 'print:ready',
  syncStatus: 'sync:status',
  /** main -> renderer: the sync status changed. */
  syncChanged: 'sync:changed',
  syncServerInfo: 'sync:server-info',
  syncSignIn: 'sync:sign-in',
  syncWorkspaces: 'sync:workspaces',
  syncEnable: 'sync:enable',
  syncDisable: 'sync:disable',
  syncRetry: 'sync:retry',
  syncNow: 'sync:now',
  /** A server on this computer (Settings → Sync): is Docker there, is one running. */
  localServerCheck: 'local-server:check',
  /** Set it up (or start it again); progress comes as localServerProgress. */
  localServerSetup: 'local-server:setup',
  /** main -> renderer: a step of the setup. */
  localServerProgress: 'local-server:progress',
  /** Start, stop or restart it. */
  localServerControl: 'local-server:control',
  /** When it starts and stops by itself (with the computer, the app, a schedule). */
  localServerAutoGet: 'local-server:auto-get',
  localServerAutoSet: 'local-server:auto-set',
  /** Teammates over SSH: the gateway's settings, the router mapping (UPnP). */
  localServerSshGet: 'local-server:ssh-get',
  localServerSshSet: 'local-server:ssh-set',
  localServerRelaySet: 'local-server:relay-set',
  localServerRelayRemove: 'local-server:relay-remove',
  localServerRelayCheck: 'local-server:relay-check',
  /** Pause syncing (signed in, nothing sent or received) and resume. */
  syncPause: 'sync:pause',
  syncResume: 'sync:resume',
  /** Saved servers: switch to one (or to a new one: null), and forget one. */
  syncServerSwitch: 'sync:server-switch',
  syncServerRemove: 'sync:server-remove',
  syncJoin: 'sync:join',
  /** A saved server's machine, over SSH: its host key, access, status and power. */
  remoteProbe: 'remote:probe',
  remoteSetup: 'remote:setup',
  remoteCheck: 'remote:check',
  remoteControl: 'remote:control',
  remoteForget: 'remote:forget',
  /** The "This computer" settings: the tray, start at login, the morning summary, capture. */
  desktopGet: 'desktop:get',
  desktopSet: 'desktop:set',
  /** Open the quick-capture window. */
  captureOpen: 'capture:open',
  lockInfo: 'lock:info',
  lockNow: 'lock:now',
  lockUnlock: 'lock:unlock',
  lockConfigure: 'lock:configure',
  /** main -> renderer: locked or unlocked. */
  lockChanged: 'lock:changed',
  agentsStatus: 'agents:status',
  agentsSet: 'agents:set',
  agentsChange: 'agents:change',
  /** Members, invites, groups and the profile, on the synced workspace's server. */
  syncTeam: 'sync:team',
  /** Connect one's account to an app with the browser (loopback sign-in): who signed in. */
  connectedSignIn: 'connected:signIn',
  /** Automations this device runs (a workspace that isn't synced): an automation's runs. */
  automationRuns: 'automations:runs',
  automationSecret: 'automations:secret',
  buttonSecret: 'buttons:secret',
  /** A button's "Send webhook" step, sent from the main process. */
  buttonWebhook: 'buttons:webhook',
  /** A button's "Send notification" step, shown on this device. */
  buttonNotify: 'buttons:notify',
  /** Webhook addresses allowed on this device (one that came with a document is held). */
  webhookAllow: 'webhooks:allow',
  webhooksAllowed: 'webhooks:allowed',
} as const;

export type TeamMethod = 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE';

/** A team API call from the renderer: `path` under the workspace, or `me`. */
export interface TeamRequest {
  method: TeamMethod;
  path: string;
  body?: unknown;
}

/** A file going to or coming from the server (`SyncInfo.transfers`). */
export interface TransferItem {
  key: string;
  direction: 'up' | 'down';
  name: string;
  /** In bytes, when known. */
  size: number | null;
  /** Bytes moved so far. */
  done: number;
  state: 'active' | 'queued' | 'retrying';
  attempts: number;
  /** Why the last try failed. */
  error: string | null;
  /** When it tries again (retrying). */
  retryAt: number | null;
}

/**
 * The order files move in: changes first, a file being opened next, then oldest first; a
 * few at a time.
 */
export interface TransfersInfo {
  /** Moving now. */
  active: TransferItem[];
  /** Next in line, in order (the first few). */
  next: TransferItem[];
  /** Waiting to try again after a failure. */
  retrying: TransferItem[];
  /** How many wait in each direction. */
  queued: { up: number; down: number };
}

/** Where this device's sync stands (shown in the sidebar and Settings → Sync). */
export interface SyncInfo {
  /** off: not set up; account: signed in, no workspace chosen yet; on: syncing a workspace. */
  mode: 'off' | 'account' | 'on';
  server: string | null;
  account: { email: string; name: string } | null;
  workspace: { id: string; name: string } | null;
  state:
    | 'off'
    | 'stopped'
    | 'paused'
    | 'connecting'
    | 'catching-up'
    | 'live'
    | 'offline'
    | 'unauthorized'
    | 'error';
  reason: string | null;
  /** When the next reconnect happens (offline). */
  retryAt: number | null;
  /** Local changes the server hasn't stored yet. */
  pending: number;
  /** Attachments waiting to upload. */
  files: number;
  /** Attachments moving now and waiting, in order (the desktop). */
  transfers?: TransfersInfo;
  lastSyncedAt: number | null;
  /**
   * Changes reach the server only on Sync now (through the local hub); `pending` counts what
   * hasn't. Absent: as soon as they're made.
   */
  manual?: boolean;
  /** A Sync now is running. */
  syncing?: boolean;
  /** The session token is encrypted with the system keyring. */
  secureStorage: boolean;
  /** The scopes the person can read (`null` until the server has said, or not syncing). */
  scopes: SyncScope[] | null;
  /** Encrypted teamspaces on this computer (null: it can't open them, e.g. no local hub). */
  e2e?: SyncE2e | null;
  /** The servers this workspace has signed in to (the current one first). */
  servers?: SavedServerInfo[];
}

/** A server signed in to before: switch to it without typing its address (or password). */
export interface SavedServerInfo {
  id: string;
  url: string;
  account: { email: string; name: string } | null;
  /** The workspace synced with it, and whose it is (null when not known yet). */
  workspace?: { name: string; owner: string | null } | null;
  /** Its sign-in is kept: switching needs no password. */
  signedIn: boolean;
  /** The server this workspace uses now. */
  current: boolean;
  /** Its machine is reachable over SSH to start, stop and restart it. */
  remote: { host: string; port: number; username: string; project: string } | null;
  /** Reached over SSH through its gateway (joined with an invite code), and how that stands. */
  ssh?: {
    host: string;
    port: number;
    /** The VPS it goes through, if any. */
    relay?: string | null;
    state: 'connecting' | 'connected' | 'offline';
    error?: string | null;
  } | null;
}

/** Join a server over SSH with an invite code: the account's name and password there. */
export interface SyncJoin {
  code: string;
  name: string;
  password: string;
}

/** How to reach a server's machine over SSH (a VPS, or another computer). */
export interface RemoteLogin {
  host: string;
  port: number;
  username: string;
}

/**
 * Set up SSH access to a saved server's machine: with its password once (the app then makes
 * its own key and adds it to the account's authorized_keys; the password isn't kept), or a
 * key file on this computer. `fingerprint` is the host key the person checked (`remoteProbe`).
 */
export interface RemoteSetup extends RemoteLogin {
  fingerprint: string;
  auth: { kind: 'password'; password: string } | { kind: 'key'; path: string };
}

/** A server's machine as seen over SSH. */
export interface RemoteServerInfo {
  state: LocalServerState | 'unreachable';
  /** Why: can't connect, Docker's answer, or the last lines of a server that doesn't answer. */
  detail: string | null;
}

/** A scope the person can read (teamspace, private pages, shared page), with their role. */
export interface SyncScope {
  id: string;
  kind: 'teamspace' | 'private' | 'shared';
  name: string;
  treeDoc: string;
  parent: string;
  role: 'full' | 'edit' | 'content' | 'comment' | 'view';
  /** Bit 0: end-to-end encrypted. */
  flags?: number;
}

/** This computer and the encrypted teamspaces (from the local hub). */
export interface SyncE2e {
  /** Encrypted teamspaces it has no key for yet. */
  waiting: string[];
  /** Changes kept that can't be read yet. */
  locked: number;
  /** Changes refused (forged, or not for their page). */
  broken: number;
  error: string | null;
}

export interface SyncServerInfo {
  server: string;
  version?: string;
  signup: 'open' | 'invite' | 'disabled';
  needsSetup: boolean;
  providers: { id: string; name: string }[];
}

export type SyncSignIn =
  | { kind: 'password'; server: string; email: string; password: string }
  | {
      kind: 'signup';
      server: string;
      email: string;
      name: string;
      password: string;
      invite?: string;
    }
  | { kind: 'sso'; server: string; provider: string; invite?: string };

export type SyncEnable =
  | { mode: 'upload'; name: string }
  | { mode: 'merge'; workspaceId: string }
  | { mode: 'replace'; workspaceId: string };

/** IPC results that can fail with a message for the user. */
export type Result<T = true> = { ok: T } | { error: string };

/** A server on this computer, in Docker (src/main/server-setup.ts). */
export interface LocalServerInfo {
  /**
   * ready: this account can use Docker; missing: not installed; not-running: installed, not
   * started; no-access: running, but this account may not use it (Linux).
   */
  docker: 'ready' | 'missing' | 'not-running' | 'no-access';
  /** Docker can be installed or started here with the person's password (Linux, pkexec). */
  canInstall: boolean;
  /** The server set up here before (`null`: never), and whether it answers now. */
  url: string | null;
  running: boolean;
  /** What it's doing (see `LocalServerState`). */
  state: LocalServerState;
  /** Why: Docker isn't running, or the last lines of a server that doesn't answer. */
  detail: string | null;
  /**
   * How it runs: in Docker (Linux, and a Mac or Windows PC set up that way before), or built
   * into the app (`builtin`: Windows and macOS; the app downloads its database, no Docker).
   */
  engine?: 'docker' | 'builtin';
}

/**
 * not-set-up: never set up here; stopped: not running; starting: its container runs but it
 * doesn't answer yet; running: it answers; unhealthy: it runs but hasn't answered for minutes.
 */
export type LocalServerState = 'not-set-up' | 'stopped' | 'starting' | 'running' | 'unhealthy';

export type LocalServerAction = 'start' | 'stop' | 'restart';

/** On and off windows: on `days` (0 Sunday … 6 Saturday), from `from` to `to` ("HH:MM"). */
export interface ServerSchedule {
  on: boolean;
  days: number[];
  from: string;
  to: string;
}

/** When the server on this computer starts and stops by itself. */
export interface ServerAuto {
  /** Start with the computer (Docker's restart policy). */
  withComputer: boolean;
  /** Start it when the app opens. */
  startWithApp: boolean;
  /** Stop it when the app quits (not when it only closes to the tray). */
  stopOnQuit: boolean;
  /** Run it only in these hours (checked while the app or its tray runs). */
  schedule: ServerSchedule;
}

/** Teammates over SSH on the server here: its gateway's port, and what teammates connect to. */
export interface LocalServerSsh {
  enabled: boolean;
  /** Where the gateway listens on this computer. */
  listenPort: number;
  /** The address (name or IP) and port teammates use, put in invite codes. */
  publicHost: string;
  publicPort: number;
}

/** Teammates over SSH, as Settings shows it. */
export interface TeammatesSsh extends LocalServerSsh {
  /** Ask the router to forward the port (UPnP), renewed while the app runs. */
  upnp: boolean;
  /** How that went: off, working on it, mapped, or it failed (`error` says why). */
  router: {
    state: 'off' | 'mapping' | 'mapped' | 'failed';
    /** The router's outside address, and whether it's reachable from the internet. */
    externalAddress: string | null;
    kind: 'public' | 'private' | 'cgnat' | 'invalid' | null;
    /** This computer's address on the home network (for a manual port forward). */
    localAddress: string | null;
    error: string | null;
  };
  /** Through a VPS of yours, when set up (teammates' invite codes then go through it). */
  relay: TeammatesRelay | null;
}

/** The relay on a VPS: where it is, and the port on its loopback the server listens on. */
export interface TeammatesRelay {
  host: string;
  port: number;
  user: string;
  /** The VPS's host key, `SHA256:…` */
  fingerprint: string;
  remotePort: number;
}

/** Whether the server answers through the relay (`error` says why not). */
export type RelayCheck = { state: 'connected' } | { state: 'offline'; error: string };

export type LocalServerStep = 'docker' | 'download' | 'start' | 'ready';

export interface LocalServerProgress {
  step: LocalServerStep;
  /** The latest line from Docker or the install script. */
  detail?: string;
}

export type ExportFormat = 'markdown' | 'html' | 'pdf' | 'backup';

export interface ExportRequest {
  format: ExportFormat;
  /** The page to export; without it, the whole workspace. */
  pageId?: string;
  includeSubpages?: boolean;
  pdf?: { pageSize: 'A4' | 'Letter'; scale: number };
}

export type ExportStatus =
  | { state: 'running'; done: number; total: number }
  | { state: 'done'; path: string }
  | { state: 'cancelled' }
  | { state: 'failed'; error: string };

export type ThemeSource = 'system' | 'light' | 'dark';

/** Where updating this install stands (only the AppImage updates itself). */
export interface UpdateState {
  supported: boolean;
  /** Installing asks for the person's password (the .deb). */
  asksPassword?: boolean;
  /** The version running. */
  current: string;
  /** Look for updates by itself. */
  auto: boolean;
  /** `available`: an unsigned Mac build found a new version, to download and install by hand. */
  status: 'idle' | 'checking' | 'none' | 'available' | 'downloading' | 'ready' | 'error';
  /** With `available`: the new version's .dmg. */
  download?: string | null;
  /** The version found (downloading or ready). */
  version: string | null;
  progress: number | null;
  error: string | null;
}

/** An attachment stored in the workspace (see FileStore). */
export type { LinkedFileStatus } from '@workspace/core';

export interface FileRef {
  id: string;
  name: string;
  mime: string;
  size: number;
}

export interface LinkPreview {
  url: string;
  title: string;
  description: string;
  image: string | null;
  icon: string | null;
  siteName: string | null;
}

export interface ImportReportInfo {
  /** The page holding the import. */
  rootId: string;
  pages: number;
  databases: number;
  rows: number;
  files: number;
  warnings: string[];
  /** Each with its kind and page (Notion, connected): the import report. */
  issues?: ImportIssue[];
  source?: string;
}

/** What a Notion token can see, before importing (or why it can't be used). */
export type NotionCheck =
  | { ok: true; workspace: string | null; pages: number; databases: number }
  | { ok: false; error: string };

export type ImportStatus =
  | { state: 'running'; done: number; total: number }
  | { state: 'done'; report: ImportReportInfo }
  | { state: 'cancelled' }
  | { state: 'failed'; error: string };

/** What an AI app on this computer may do in the workspace (the hub enforces it). */
export type LocalAgentAccess = 'read' | 'write';

/** An AI app set up in Settings → Connect AI. */
export interface LocalAgentClient {
  /** Its id: the bridge names it (`--client`), and the hub looks it up. */
  id: string;
  name: string;
  access: LocalAgentAccess;
}

export type LocalAgentChange =
  | { kind: 'add'; name: string; access: LocalAgentAccess }
  | { kind: 'access'; id: string; access: LocalAgentAccess }
  | { kind: 'remove'; id: string };

/** AI apps on this computer (Settings): the hub's switch, and how they start the bridge. */
export interface LocalAgentsInfo {
  enabled: boolean;
  workspaceId: string;
  clients: LocalAgentClient[];
  command: string;
  script: string;
  env: Record<string, string>;
}

/** How a quick-capture shortcut stands on this computer. */
export type ShortcutState =
  /** Registered: it works from any app. */
  | 'works'
  /** Another app has it. */
  | 'taken'
  /** Not one Electron understands. */
  | 'invalid'
  /** None set. */
  | 'off'
  /** A Wayland session: apps can't always listen for keys everywhere; bind the command. */
  | 'wayland';

/** The "This computer" settings tab (desktop only). */
export interface DesktopInfo {
  keepInTray: boolean;
  openAtLogin: boolean;
  /** Null when this build can't start itself at login (Snap, Flatpak), with why. */
  loginUnsupported: string | null;
  /** `HH:MM`, or null for off. */
  morningSummary: string | null;
  /** An Electron accelerator, e.g. `CommandOrControl+Alt+N`; null for none. */
  captureShortcut: string | null;
  shortcutState: ShortcutState;
  /** A command that opens quick capture, for a shortcut set in the system's settings. */
  captureCommand: string;
}

export type DesktopChange =
  | { kind: 'keepInTray'; value: boolean }
  | { kind: 'openAtLogin'; value: boolean }
  | { kind: 'morningSummary'; value: string | null }
  | { kind: 'captureShortcut'; value: string | null };

/** When the app locks itself (Settings → This computer → Lock). */
export type LockMode = 'off' | 'start' | 'idle';

/** The lock, for the lock screen and Settings. */
export interface LockInfo {
  mode: LockMode;
  /** With `idle`: after this many minutes away. */
  idleMinutes: number;
  locked: boolean;
  /** How it unlocks: the computer's own sign-in, or Workspace's PIN only. */
  method: 'hello' | 'polkit' | 'touchid' | 'pin';
  /** "Windows Hello", "Your Ubuntu password", "A PIN for Workspace". */
  methodLabel: string;
  /** While wrong PINs make it wait: when the next try is allowed. */
  retryAt: number | null;
}

/** Unlock with the computer's sign-in, or with Workspace's PIN. */
export type LockProof = { system: true } | { pin: string };

export type LockResult =
  | { ok: true; info: LockInfo }
  | {
      ok: false;
      reason: 'wrong' | 'wait' | 'denied' | 'unavailable' | 'error' | 'invalid';
      retryAt?: number;
    };

/** Settings' change: the mode, and a new PIN (needed to turn it on). */
export interface LockConfigure {
  mode: LockMode;
  idleMinutes: number;
  newPin?: string;
}
