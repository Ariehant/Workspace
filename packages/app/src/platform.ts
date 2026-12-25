import type { ImportIssue } from '@workspace/importers/report';
import type {
  DocTransport,
  LinkedFileRef,
  LinkedFileStatus,
  NotificationData,
  NotificationKind,
  SearchOptions,
  User,
} from '@workspace/core';
import type { FileRef, LinkPreview } from '@workspace/editor';
import type { ThemePreference } from '@workspace/ui';

/** Commands the host (e.g. the Electron menu) can send to the UI. */
export type AppCommand =
  | 'new-page'
  | 'toggle-sidebar'
  | 'quick-find'
  | 'go-back'
  | 'go-forward'
  | 'new-tab'
  | 'close-tab'
  | 'next-tab'
  | 'prev-tab'
  | 'sync-settings'
  | 'settings';

/** Text or a link shared to Workspace from another app, as a title and a note. */
export interface SharedItem {
  title: string;
  note: string;
}

export interface SearchHit {
  id: string;
  title: string;
  icon: string | null;
  /** For a database row, its database; `null` for pages. */
  databaseId: string | null;
  /** Matching excerpt with hits wrapped in `[` `]`. */
  snippet: string;
  createdAt?: number;
  updatedAt?: number;
}

/**
 * Everything the shared UI needs from its host. The Electron preload implements it
 * over IPC; the web app will implement it over the sync server.
 */
export interface Platform {
  transport: DocTransport;
  getSetting<T>(key: string): Promise<T | undefined>;
  setSetting(key: string, value: unknown): void;
  /** Lets the host match native chrome (title bar, menus) to the app theme. */
  setTheme(theme: ThemePreference): void;
  /** The app's zoom (the desktop; a browser has its own). */
  zoom?: ZoomPlatform;
  /** Versions, and updates where the host updates itself (the AppImage). */
  about?: AboutPlatform;
  onCommand(listener: (command: AppCommand) => void): () => void;
  /** Something shared from another app (the phone apps' Share → Workspace): add it somewhere. */
  onShared?(listener: (item: SharedItem) => void): () => void;
  /** The host asks to show a page, optionally scrolled to a block (links, notifications). */
  onNavigate(listener: (pageId: string, blockId: string | null) => void): () => void;
  /** Open a page in a new window. */
  openWindow(pageId: string): void;
  /** Full-text search over page titles and content, with quick find's filters and sorting. */
  search(query: string, options?: SearchOptions): Promise<SearchHit[]>;
  /** Search in a page needs the ids inside it (`underIds`): a server doesn't keep the tree. */
  searchUnderByIds?: boolean;
  /**
   * Where a page lives, from the index: `databaseId` null for a workspace page, the
   * database for a row; `null` when unknown.
   */
  locatePage(id: string): Promise<{ databaseId: string | null } | null>;
  /** The person using the app (the local user until accounts exist). */
  getUser(): Promise<User>;
  /** The UI has loaded the workspace and rendered. */
  ready(): void;
  /** Store a file in the workspace's attachments. */
  importFile(file: File): Promise<FileRef>;
  /** URL the UI can load a stored file from. */
  fileUrl(id: string): string;
  /** Open a stored file with the system's default app. */
  openFile(id: string): void;
  /** Title, description and image for a web bookmark. */
  linkPreview(url: string): Promise<LinkPreview | null>;
  /**
   * Linked files (Phase 8 N9): pointers to files on this computer, and where the
   * workspace's linked folders are on it. Hosts with files of their own (the desktop).
   */
  linkedFiles?: {
    /**
     * Pick files to link (`one`: a file to locate a moved one, or to choose one this computer
     * wasn't given, suggesting `name`). What's picked may be used on this computer.
     */
    pick(one: boolean, name?: string): Promise<LinkedFileRef[]>;
    status(ref: LinkedFileRef): Promise<LinkedFileStatus>;
    /** Open with the default app; false if it couldn't (or wasn't confirmed). */
    open(ref: LinkedFileRef): Promise<boolean>;
    /** Show it in the file manager. */
    reveal(ref: LinkedFileRef): Promise<boolean>;
    /** A URL the UI can show a linked image from (files granted on this computer only). */
    previewUrl(ref: LinkedFileRef): string;
    /** Where each linked folder is on this computer. */
    folders(): Promise<Record<string, string>>;
    /** Ask where folder `name` is here; resolves its path, or null if cancelled. */
    chooseFolder(name: string): Promise<string | null>;
    forgetFolder(name: string): Promise<void>;
  };
  /** Pages and rows that link to a page (mentions, links, link-to-page, relations). */
  backlinks(pageId: string): Promise<Backlink[]>;
  /** How many pages show a synced block. */
  syncedPlaces(syncedId: string): Promise<number>;
  /** The next reminders, soonest first (Home's Upcoming; hosts that keep them). */
  upcoming?(): Promise<UpcomingReminder[]>;
  /** Database rows dated from `from` to `to` (wall-clock times), soonest first. */
  upcomingEvents?(from: string, to: string): Promise<UpcomingEvent[]>;
  /** My tasks: rows from every database assigned to `userId` (a Person property). */
  myTasks?(userId: string, includeDone: boolean): Promise<MyTask[]>;
  /** The online check of shared pages: who of the people with access is there. */
  onlineCheck?: OnlineCheckPlatform;
  /** Page history: saved versions of a doc, newest first. */
  listVersions(docId: string): Promise<DocVersionInfo[]>;
  /** The saved Yjs state of a version. */
  getVersion(id: number): Promise<Uint8Array | null>;
  /** Save the current state of a doc as a version (before a restore, a template…). */
  snapshot(docId: string, reason: string): Promise<number | null>;
  /** Export pages or the workspace; asks where to save. Resolves false if cancelled. */
  startExport(request: ExportRequest): Promise<boolean>;
  cancelExport(): void;
  onExportStatus(listener: (status: ExportStatus) => void): () => void;
  /** Render Mermaid diagrams to SVG when an export asks (source → SVG). */
  provideDiagrams(render: (sources: string[]) => Promise<Record<string, string>>): () => void;
  /** Unsplash covers (web app, on a server with a key). */
  unsplash?: UnsplashPlatform;
  /** Replace the workspace with a backup (asks for the file and confirms first). */
  restoreBackup(): Promise<boolean>;
  /** A print view has finished rendering. */
  printReady(): void;
  /**
   * Import files (asks which); pages go under a new top-level page, in page tree `tree`
   * (a section of a server workspace; default: the workspace doc). `source` is the app they
   * come from (`ImportSourceKey`), for the file picker's filter.
   */
  startImport(tree?: string, source?: string): Promise<boolean>;
  cancelImport(): void;
  onImportStatus(listener: (status: ImportStatus) => void): () => void;
  /** Move a Notion workspace across through Notion's API (the desktop). */
  notion?: NotionImportPlatform;
  /** Sync with a server (the desktop; the web app is always on its server). */
  sync?: SyncPlatform;
  /** AI apps on this computer, through the local hub (the desktop). */
  localAgents?: LocalAgentsPlatform;
  /** The desktop app on this computer: the tray, start at login, quick capture. */
  desktop?: DesktopPlatform;
  /** The desktop's app lock (the computer's sign-in, or a PIN). */
  lock?: LockPlatform;
  /** What this host can do; a missing feature means yes (the desktop has them all). */
  features?: Partial<Record<Feature, boolean>>;
  /** The signed-in account (the web app), shown in the workspace menu. */
  account?: AccountInfo;
  /**
   * The workspace's server: members, invites, groups and the account's profile. The
   * web app always has one; the desktop while it syncs a workspace.
   */
  team?: TeamPlatform;
  /** The scopes the person can read (a server workspace); see `ScopesPlatform`. */
  scopes?: ScopesPlatform;
  /** End-to-end encrypted teamspaces, where this app has the secure core; see `E2ePlatform`. */
  e2e?: E2ePlatform;
  /** Notifications from the server as they arrive (a server workspace; the inbox). */
  notifications?: NotificationsPlatform;
  /**
   * Automations and button steps the host runs itself, for a workspace that isn't on a
   * server (the desktop). With a server (`team`), the server runs them instead.
   */
  automations?: LocalAutomationsPlatform;
}

export interface AboutPlatform {
  appVersion(): Promise<string>;
  /** The server's version, while on one; null otherwise. */
  serverVersion?(): Promise<string | null>;
  /** Where the source code is (the server's, in the web app); default: the project's. */
  sourceUrl?(): Promise<string | null>;
  updates?: UpdatesPlatform;
}

/** Where updating this install stands. */
export interface UpdateInfo {
  /** This install updates itself (Windows, the AppImage, the .deb; Snap and Flatpak: their stores). */
  supported: boolean;
  /** Installing asks for the person's password (the .deb). */
  asksPassword?: boolean;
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

export interface UpdatesPlatform {
  get(): Promise<UpdateInfo>;
  check(): void;
  /** Restart into the downloaded version (`available`: open the new version's download). */
  install(): void;
  setAuto(on: boolean): void;
  onChange(listener: (info: UpdateInfo) => void): () => void;
}

/** The app's zoom level, as a factor (1.1 is 110%), shared by every window. */
export interface ZoomPlatform {
  get(): Promise<number>;
  set(factor: number): void;
  onChange(listener: (factor: number) => void): () => void;
}

/** An automation's run, as its run log shows it. */
export interface AutomationRun {
  id: string;
  at: number;
  rowId: string | null;
  status: 'done' | 'failed' | 'pending';
  error: string | null;
  result: unknown;
}

export interface LocalAutomationsPlatform {
  /** An automation's recent runs, newest first. */
  runs(databaseId: string, automationId: string): Promise<AutomationRun[]>;
  /** The secret an automation's webhooks are signed with. */
  secret(databaseId: string, automationId: string): Promise<string>;
  /** The secret button webhooks are signed with. */
  buttonSecret(): Promise<string>;
  /** A button's "Send webhook" step. */
  buttonWebhook(request: {
    url: string;
    headers: Record<string, string>;
    body: unknown;
    label: string;
  }): void;
  /** A button's "Send notification" step (shown on this device). */
  buttonNotify(request: { title: string; body: string; pageId: string | null }): void;
  /**
   * Allow a webhook address on this device: one typed here, or one that came with a
   * document and was looked at. Asks first (outside the page) for plain http or an address
   * on this computer or its network.
   */
  allowWebhook(url: string): Promise<WebhookAllowResult>;
  /** Which of these webhook addresses are allowed on this device. */
  webhooksAllowed(urls: string[]): Promise<boolean[]>;
}

export type WebhookAllowResult = { ok: true } | { ok: false; error: string };

/** The server's notifications, live (the list itself is the team API's). */
export interface NotificationsPlatform {
  onNotification(listener: (notification: NotificationData) => void): () => void;
  /** A system notification was clicked: show what it's about. */
  onOpen?(listener: (notification: NotificationData) => void): () => void;
  /** Which kinds show as system notifications (the desktop; a missing kind: yes). */
  systemKinds?: {
    get(): Promise<Partial<Record<NotificationKind, boolean>>>;
    set(kinds: Partial<Record<NotificationKind, boolean>>): void;
  };
}

/**
 * A scope the person can read, as the server last said: a teamspace, someone's private
 * pages, or a page shared on its own. Its pages are in its tree doc.
 */
export interface ScopeInfo {
  id: string;
  kind: 'teamspace' | 'private' | 'shared';
  name: string;
  treeDoc: string;
  /** The scope it inherits access from ('' if none). */
  parent: string;
  role: 'full' | 'edit' | 'content' | 'comment' | 'view';
  /** Bit 0: end-to-end encrypted (its pages are sealed: the server can't read them). */
  flags?: number;
}

/** Is this scope an end-to-end encrypted teamspace? */
export const isEncryptedScope = (scope: { flags?: number }) => ((scope.flags ?? 0) & 1) === 1;

/** This device and the encrypted teamspaces (`null`: it can't open them, e.g. no local hub). */
export interface E2eStatus {
  /** Encrypted teamspaces this device has no key for yet (a teammate's device hands it over). */
  waiting: string[];
  /** Changes kept that can't be read yet (they wait for their key). */
  locked: number;
  /** Changes refused: forged, or not for this page. */
  broken: number;
  error: string | null;
}

export interface E2ePlatform {
  get(): Promise<E2eStatus | null>;
  onChange(listener: (status: E2eStatus | null) => void): () => void;
}

export interface ScopesPlatform {
  /**
   * The scopes, or `null` when the workspace isn't on a server (or the server hasn't
   * said yet): then its one tree, the workspace doc, is all the user's.
   */
  get(): Promise<ScopeInfo[] | null>;
  onChange(listener: (scopes: ScopeInfo[] | null) => void): () => void;
  /**
   * Hosts that place new docs themselves (the web app) ask the app which scope a doc
   * belongs in: its page's tree's. The desktop works it out from its own copy.
   */
  setResolver?(resolve: ((docId: string) => string | null) | null): void;
}

export type TeamMethod = 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE';

export interface TeamPlatform {
  /**
   * Call the server: `path` is under the workspace (`members`, `invites/<id>`,
   * `groups/<id>/members/<user>`…), or `me` (and `me/…`) for the account. Rejects with the server's
   * message.
   */
  request<T>(method: TeamMethod, path: string, body?: unknown): Promise<T>;
  /**
   * Sign in to a connected app in the system browser, back to a one-off listener on this
   * computer (the desktop app): the built-in sign-in, wherever the server is.
   */
  signInWithBrowser?(pluginId: string): Promise<{ app: string; account: string | null }>;
}

/** Features some hosts don't have (the web app hides them rather than break). */
export type Feature = 'export' | 'import' | 'backup' | 'history' | 'backlinks';

export const can = (platform: Platform, feature: Feature): boolean =>
  platform.features?.[feature] !== false;

export interface AccountInfo {
  name: string;
  email: string;
  /** The workspace this window shows. */
  workspace: string;
  switchWorkspace(): void;
  signOut(): void;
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

/** Where this device's sync stands. */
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
  /**
   * The session token is saved, encrypted with the system keyring. Without a secure keyring it's
   * kept for this run only (sign in again after a restart).
   */
  secureStorage: boolean;
  /** The scopes the person can read (`null` until the server has said, or not syncing). */
  scopes: ScopeInfo[] | null;
  /** The servers this workspace has signed in to, the current one first (the desktop). */
  servers?: SavedServerInfo[];
}

/** A server signed in to before: switch to it without its address (or password, if kept). */
export interface SavedServerInfo {
  id: string;
  url: string;
  account: { email: string; name: string } | null;
  /** The workspace synced with it, and whose it is (null when not known yet). */
  workspace?: { name: string; owner: string | null } | null;
  /** Its sign-in is kept. */
  signedIn: boolean;
  current: boolean;
  /** Its machine is reachable over SSH (start, stop, restart). */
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

/** SSH access to a saved server's machine: the password once, or a key file here. */
export interface RemoteSetup {
  host: string;
  port: number;
  username: string;
  /** The host key fingerprint the person checked. */
  fingerprint: string;
  auth: { kind: 'password'; password: string } | { kind: 'key'; path: string };
}

export interface RemoteServerInfo {
  state: LocalServerInfo['state'] | 'unreachable';
  detail: string | null;
}

/** Saved servers' machines over SSH (the desktop). */
export interface RemotePlatform {
  probe(host: string, port: number): Promise<SyncResult<{ fingerprint: string }>>;
  setup(id: string, setup: RemoteSetup): Promise<SyncResult<{ project: string }>>;
  check(id: string): Promise<SyncResult<RemoteServerInfo>>;
  control(id: string, action: 'start' | 'stop' | 'restart'): Promise<SyncResult>;
  forget(id: string): Promise<SyncResult<{ keyRemoved: boolean }>>;
}

export interface SyncServerInfo {
  server: string;
  version?: string;
  signup: 'open' | 'invite' | 'disabled';
  needsSetup: boolean;
  providers: { id: string; name: string }[];
}

export type SyncResult<T = true> = { ok: T } | { error: string };

/** A server on this computer, in Docker (the desktop). */
export interface LocalServerInfo {
  /**
   * ready: this account can use Docker; missing: not installed; not-running: installed, not
   * started; no-access: running, but this account may not use it (Linux).
   */
  docker: 'ready' | 'missing' | 'not-running' | 'no-access';
  /** Docker can be installed or started here with the person's password (Linux). */
  canInstall: boolean;
  /** The server set up here before (`null`: never), and whether it answers now. */
  url: string | null;
  running: boolean;
  /**
   * not-set-up: never set up here; stopped; starting: up, not answering yet; running: it
   * answers; unhealthy: up but not answering for minutes (`detail` has its last log lines).
   */
  state: 'not-set-up' | 'stopped' | 'starting' | 'running' | 'unhealthy';
  detail: string | null;
  /** In Docker, or built into the app (Windows and macOS: no Docker needed). */
  engine?: 'docker' | 'builtin';
}

/** On and off windows: on `days` (0 Sunday … 6 Saturday), from `from` to `to` ("HH:MM"). */
export interface ServerSchedule {
  on: boolean;
  days: number[];
  from: string;
  to: string;
}

/** When the server on this computer starts and stops by itself. */
export interface ServerAuto {
  withComputer: boolean;
  startWithApp: boolean;
  stopOnQuit: boolean;
  schedule: ServerSchedule;
}

/** Teammates over SSH on the server here (the desktop): its gateway, and the router. */
export interface TeammatesSsh {
  enabled: boolean;
  /** Where the gateway listens on this computer. */
  listenPort: number;
  /** The address and port teammates use (in invite codes). */
  publicHost: string;
  publicPort: number;
  /** Ask the router to forward the port (UPnP), renewed while the app runs. */
  upnp: boolean;
  router: {
    state: 'off' | 'mapping' | 'mapped' | 'failed';
    externalAddress: string | null;
    /** Only a public outside address can be reached from the internet. */
    kind: 'public' | 'private' | 'cgnat' | 'invalid' | null;
    /** This computer's address at home (for a manual port forward). */
    localAddress: string | null;
    error: string | null;
  };
  /** Through a VPS of yours, when set up. */
  relay: TeammatesRelay | null;
}

/** The relay on a VPS, and the port on its loopback the server listens on. */
export interface TeammatesRelay {
  host: string;
  port: number;
  user: string;
  /** The VPS's host key, `SHA256:…` */
  fingerprint: string;
  remotePort: number;
}

export type TeammatesSshDraft = Omit<TeammatesSsh, 'router' | 'relay'>;

export interface LocalServerProgress {
  step: 'docker' | 'download' | 'start' | 'ready';
  /** The latest line from Docker or the install script. */
  detail?: string;
}

/** "Set up a server on this computer": the server and its database, in Docker. */
export interface LocalServerPlatform {
  check(): Promise<LocalServerInfo>;
  /** Set it up, or start it again; its address once it answers. */
  setup(): Promise<SyncResult<{ url: string }>>;
  onProgress(listener: (progress: LocalServerProgress) => void): () => void;
  /** Start, stop or restart it (set up before). */
  control?(action: 'start' | 'stop' | 'restart'): Promise<SyncResult>;
  /** When it starts and stops by itself. */
  auto?(): Promise<ServerAuto>;
  /** Change that; `applied` false: Docker's setting changes the next time it starts. */
  setAuto?(next: ServerAuto): Promise<SyncResult<{ auto: ServerAuto; applied: boolean }>>;
  /** Teammates over SSH. */
  ssh?(): Promise<TeammatesSsh>;
  /** Change it; `applied` false: a stopped server takes it when it starts. */
  setSsh?(next: TeammatesSshDraft): Promise<SyncResult<{ ssh: TeammatesSsh; applied: boolean }>>;
  /** Set up the relay on a VPS (its login is used once, not kept). */
  setRelay?(setup: RemoteSetup): Promise<SyncResult<{ ssh: TeammatesSsh; applied: boolean }>>;
  /** Stop using it; `command` takes its keys out on the VPS. */
  removeRelay?(): Promise<
    SyncResult<{ ssh: TeammatesSsh; applied: boolean; command: string | null }>
  >;
  /** Whether the server answers through the relay. */
  checkRelay?(): Promise<{ state: 'connected' } | { state: 'offline'; error: string } | null>;
}

export interface SyncPlatform {
  status(): Promise<SyncInfo>;
  onChange(listener: (info: SyncInfo) => void): () => void;
  /** Check a server address and what sign-in it offers. */
  serverInfo(url: string): Promise<SyncResult<SyncServerInfo>>;
  signIn(
    request:
      | { kind: 'password'; server: string; email: string; password: string }
      | {
          kind: 'signup';
          server: string;
          email: string;
          name: string;
          password: string;
          invite?: string;
        }
      | { kind: 'sso'; server: string; provider: string; invite?: string },
  ): Promise<SyncResult>;
  workspaces(): Promise<SyncResult<{ id: string; name: string; role: string }[]>>;
  enable(
    request:
      | { mode: 'upload'; name: string }
      | { mode: 'merge'; workspaceId: string }
      | { mode: 'replace'; workspaceId: string },
  ): Promise<SyncResult>;
  /** Stop syncing and sign out (the pages stay on this device). */
  disable(): Promise<SyncResult>;
  retry(): void;
  /** Send and get changes now (a workspace that syncs by hand; see `SyncInfo.manual`). */
  syncNow?(): Promise<SyncResult>;
  /** Pause syncing (still signed in; changes wait on this device) and resume. */
  pause?(): Promise<SyncResult>;
  resume?(): Promise<SyncResult>;
  /** A server on this computer (the desktop). */
  localServer?: LocalServerPlatform;
  /**
   * Switch to a saved server (null: to a new one). This stops syncing the current one (the
   * pages stay) and keeps its sign-in; `signedIn` false: sign in to the chosen one next.
   */
  switchServer?(
    id: string | null,
  ): Promise<SyncResult<{ signedIn: boolean; server: string | null }>>;
  /** Forget a saved server (not the current one). */
  removeServer?(id: string): Promise<SyncResult>;
  /** Saved servers' machines over SSH. */
  remote?: RemotePlatform;
  /**
   * Join a server over SSH with an invite code (the desktop): the account's name and password
   * there. Then pick the workspace to sync, as after signing in.
   */
  join?(request: {
    code: string;
    name: string;
    password: string;
  }): Promise<SyncResult<{ workspace: string }>>;
}

export interface ImportReport {
  /** The page holding the import. */
  rootId: string;
  pages: number;
  databases: number;
  rows: number;
  files: number;
  /** Database views, templates, comment threads and custom emoji (from Notion, connected). */
  views?: number;
  templates?: number;
  comments?: number;
  emoji?: number;
  warnings: string[];
  /** The same, each with its kind and page (Notion, connected): the import report. */
  issues?: ImportIssue[];
  /** Where it came from ("Notion"), for the report. */
  source?: string;
}

/** What a Notion integration's token can see, before importing (or why it can't be used). */
export type NotionCheck =
  | { ok: true; workspace: string | null; pages: number; databases: number }
  | { ok: false; error: string };

/**
 * Importing from Notion with an integration's token. The token is used for that import only:
 * it isn't stored. How the import goes comes through `onImportStatus`, like any import.
 */
export interface NotionImportPlatform {
  check(token: string): Promise<NotionCheck>;
  /** Start; the pages go under a new top-level page, in page tree `tree`. */
  start(token: string, tree?: string): Promise<boolean>;
}

export type ImportStatus =
  | { state: 'running'; done: number; total: number }
  | { state: 'done'; report: ImportReport }
  | { state: 'cancelled' }
  | { state: 'failed'; error: string };

/** A photo from Unsplash, for covers. */
export interface UnsplashPhoto {
  id: string;
  description: string | null;
  /** A small image, for choosing. */
  thumb: string;
  /** The image to show (from Unsplash, as it asks). */
  full: string;
  author: string;
  authorUrl: string;
  /** Told when the photo is used (Unsplash asks for that, too). */
  downloadLocation: string;
}

/** Unsplash covers, through a server that has a key for it. */
export interface UnsplashPlatform {
  enabled(): Promise<boolean>;
  search(query: string): Promise<UnsplashPhoto[]>;
  /** The photo became a cover. */
  picked(photo: UnsplashPhoto): Promise<void>;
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

/** An online check made (its nonce), or not: offline, or over the limits for a while. */
export type PingResult =
  { nonce: string } | { error: 'offline' } | { error: 'limited'; retryInMs: number };

/** Asking who's there for a doc, through the server (hosts that sync). */
export interface OnlineCheckPlatform {
  /** Ask: the check's nonce, or why not (not connected, or asked too often for now). */
  ping(docId: string, manual: boolean): Promise<PingResult>;
  /** Someone answered a check (its nonce). */
  onAcked(listener: (nonce: string, userId: string, name: string) => void): () => void;
  /** Someone asked who's there (this device answered already). */
  onPinged(
    listener: (ping: { docId: string; fromId: string; fromName: string; manual: boolean }) => void,
  ): () => void;
}

/** A row assigned to someone, from any database (My tasks). */
export interface MyTask {
  rowId: string;
  title: string;
  icon: string | null;
  databaseId: string;
  databaseTitle: string;
  /** The start of its first date (`YYYY-MM-DD` or `YYYY-MM-DDTHH:MM`). */
  due: string | null;
  done: boolean;
  status: string | null;
}

/** A database row's date in a range (Meetings' upcoming events). */
export interface UpcomingEvent {
  rowId: string;
  title: string;
  icon: string | null;
  databaseId: string;
  databaseTitle: string;
  propertyId: string;
  /** Wall-clock times: `YYYY-MM-DD` (a day) or `YYYY-MM-DDTHH:MM`. */
  start: string;
  end: string;
  allDay: boolean;
}

/** A reminder still to come: an `@remind` in a page, or on a date property of a row. */
export interface UpcomingReminder {
  pageId: string;
  /** The block it's in (null for a date property's). */
  blockId: string | null;
  fireAt: number;
  text: string;
  pageTitle: string;
}

export interface Backlink {
  id: string;
  title: string;
  icon: string | null;
  databaseId: string | null;
  /** The block the link is in. */
  blockId: string | null;
  kind: string;
  snippet: string;
}

export interface DocVersionInfo {
  id: number;
  createdAt: number;
  reason: string;
  /** Kept by the server (Phase 5 M7): who changed the page since the one before. */
  authors?: string[];
}

/** AI apps on this computer (Claude Desktop and Code, Cursor, Gemini CLI, Codex, ...). */
/** What an AI app on this computer may do (the hub enforces it, not the app). */
export type LocalAgentAccess = 'read' | 'write';

/** An AI app set up for this workspace: its bridge names `id`, and the hub looks it up. */
export interface LocalAgentClient {
  id: string;
  name: string;
  access: LocalAgentAccess;
}

export type LocalAgentChange =
  | { kind: 'add'; name: string; access: LocalAgentAccess }
  | { kind: 'access'; id: string; access: LocalAgentAccess }
  | { kind: 'remove'; id: string };

export interface LocalAgentsInfo {
  enabled: boolean;
  /** The workspace they use (this one, on the hub). */
  workspaceId: string;
  /** The apps set up for it. */
  clients: LocalAgentClient[];
  /** How they start the bridge: this app's binary as Node, with its `mcp.js`. */
  command: string;
  script: string;
  env: Record<string, string>;
}

/** How the quick-capture shortcut stands (see the desktop's `ShortcutState`). */
export type ShortcutState = 'works' | 'taken' | 'invalid' | 'off' | 'wayland';

/** Settings → This computer. */
export interface DesktopSettingsInfo {
  keepInTray: boolean;
  openAtLogin: boolean;
  /** Why this build can't start itself at login (Snap, Flatpak); null when it can. */
  loginUnsupported: string | null;
  /** `HH:MM`, or null for off. */
  morningSummary: string | null;
  captureShortcut: string | null;
  shortcutState: ShortcutState;
  /** Opens quick capture, for a shortcut set in the system's own settings. */
  captureCommand: string;
}

export type DesktopSettingsChange =
  | { kind: 'keepInTray'; value: boolean }
  | { kind: 'openAtLogin'; value: boolean }
  | { kind: 'morningSummary'; value: string | null }
  | { kind: 'captureShortcut'; value: string | null };

export interface DesktopPlatform {
  get(): Promise<DesktopSettingsInfo>;
  set(change: DesktopSettingsChange): Promise<DesktopSettingsInfo>;
  openCapture(): void;
}

export type LockMode = 'off' | 'start' | 'idle';

export interface LockInfo {
  mode: LockMode;
  idleMinutes: number;
  locked: boolean;
  method: 'hello' | 'polkit' | 'touchid' | 'pin';
  /** "Windows Hello", "Your Ubuntu password", "A PIN for Workspace". */
  methodLabel: string;
  /** While wrong PINs make it wait: when the next try is allowed. */
  retryAt: number | null;
}

export type LockProof = { system: true } | { pin: string };

export type LockResult =
  | { ok: true; info: LockInfo }
  | {
      ok: false;
      reason: 'wrong' | 'wait' | 'denied' | 'unavailable' | 'error' | 'invalid';
      retryAt?: number;
    };

export interface LockPlatform {
  info(): Promise<LockInfo>;
  onChange(listener: (locked: boolean) => void): () => void;
  unlock(proof: LockProof): Promise<LockResult>;
  lockNow(): void;
  /** Turning it on needs `newPin`; once on, any change needs `proof`. */
  configure(
    change: { mode: LockMode; idleMinutes: number; newPin?: string },
    proof: LockProof | null,
  ): Promise<LockResult>;
}

export interface LocalAgentsPlatform {
  /** Null while the local hub isn't running (or is turned off). */
  status(): Promise<LocalAgentsInfo | null>;
  setEnabled(enabled: boolean): Promise<LocalAgentsInfo | null>;
  /** Set an app up, change what it may do, or remove it. */
  change(change: LocalAgentChange): Promise<LocalAgentsInfo | null>;
}
