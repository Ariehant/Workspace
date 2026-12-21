import { contextBridge, ipcRenderer } from 'electron';
import type { MyTask, UpcomingEvent } from '@workspace/storage-local';
import type { LinkedFileRef, LinkedFileStatus, SearchOptions } from '@workspace/core';
import {
  IPC,
  type DesktopChange,
  type DesktopInfo,
  type LockConfigure,
  type LockInfo,
  type LockProof,
  type LockResult,
  type ExportRequest,
  type ExportStatus,
  type ImportStatus,
  type NotionCheck,
  type FileRef,
  type LocalAgentChange,
  type LocalAgentsInfo,
  type LocalServerAction,
  type RemoteServerInfo,
  type RemoteSetup,
  type RelayCheck,
  type LocalServerInfo,
  type LocalServerProgress,
  type LinkPreview,
  type Result,
  type SyncEnable,
  type SyncJoin,
  type ServerAuto,
  type SyncInfo,
  type SyncServerInfo,
  type SyncSignIn,
  type ThemeSource,
  type TeamRequest,
  type UpdateState,
  type TeammatesSsh,
} from '../shared/ipc';

type Unsubscribe = () => void;

/** This run's key for linked previews, asked for the first time one is shown. */
let previewKey: string | undefined;

function on<Args extends unknown[]>(
  channel: string,
  listener: (...args: Args) => void,
): Unsubscribe {
  const wrapped = (_event: unknown, ...args: unknown[]) => listener(...(args as Args));
  ipcRenderer.on(channel, wrapped);
  return () => ipcRenderer.removeListener(channel, wrapped);
}

/** The only bridge between the sandboxed UI and the main process. */
const api = {
  docs: {
    open: (docId: string): Promise<Uint8Array[]> => ipcRenderer.invoke(IPC.docOpen, docId),
    push: (docId: string, update: Uint8Array): void => ipcRenderer.send(IPC.docPush, docId, update),
    close: (docId: string): void => ipcRenderer.send(IPC.docClose, docId),
    onUpdate: (listener: (docId: string, update: Uint8Array) => void): Unsubscribe =>
      on(IPC.docUpdate, listener),
  },
  presence: {
    join: (docId: string): void => ipcRenderer.send(IPC.presenceJoin, docId),
    leave: (docId: string): void => ipcRenderer.send(IPC.presenceLeave, docId),
    send: (docId: string, update: Uint8Array): void =>
      ipcRenderer.send(IPC.presenceSend, docId, update),
    onUpdate: (listener: (docId: string, update: Uint8Array) => void): Unsubscribe =>
      on(IPC.presenceUpdate, listener),
    onRejoin: (listener: () => void): Unsubscribe => on(IPC.presenceRejoin, listener),
    ping: (
      docId: string,
      manual: boolean,
    ): Promise<
      { nonce: string } | { error: 'offline' } | { error: 'limited'; retryInMs: number }
    > => ipcRenderer.invoke(IPC.presencePing, docId, manual),
    onAcked: (listener: (nonce: string, userId: string, name: string) => void): Unsubscribe =>
      on(IPC.presenceAcked, listener),
    onPinged: (
      listener: (ping: {
        docId: string;
        fromId: string;
        fromName: string;
        manual: boolean;
      }) => void,
    ): Unsubscribe => on(IPC.presencePinged, listener),
  },
  notifications: {
    on: (listener: (n: unknown) => void): Unsubscribe => on(IPC.notification, listener),
    onOpen: (listener: (n: unknown) => void): Unsubscribe => on(IPC.notificationOpen, listener),
  },
  settings: {
    get: <T>(key: string): Promise<T | undefined> => ipcRenderer.invoke(IPC.settingsGet, key),
    set: (key: string, value: unknown): void => ipcRenderer.send(IPC.settingsSet, key, value),
  },
  search: (
    query: string,
    options?: SearchOptions,
  ): Promise<
    {
      id: string;
      title: string;
      icon: string | null;
      databaseId: string | null;
      snippet: string;
      createdAt: number;
      updatedAt: number;
    }[]
  > => ipcRenderer.invoke(IPC.search, query, options),
  locatePage: (id: string): Promise<{ databaseId: string | null } | null> =>
    ipcRenderer.invoke(IPC.pageLocate, id),
  user: (): Promise<{ id: string; name: string }> => ipcRenderer.invoke(IPC.user),
  files: {
    import: (bytes: Uint8Array, name: string, mime: string): Promise<FileRef> =>
      ipcRenderer.invoke(IPC.fileImport, bytes, name, mime),
    open: (id: string): Promise<boolean> => ipcRenderer.invoke(IPC.fileOpen, id),
  },
  linkPreview: (url: string): Promise<LinkPreview | null> =>
    ipcRenderer.invoke(IPC.linkPreview, url),
  linkedFiles: {
    pick: (one: boolean, name?: string): Promise<LinkedFileRef[]> =>
      ipcRenderer.invoke(IPC.linkedPick, one, name),
    status: (ref: LinkedFileRef): Promise<LinkedFileStatus> =>
      ipcRenderer.invoke(IPC.linkedStatus, ref),
    open: (ref: LinkedFileRef): Promise<boolean> => ipcRenderer.invoke(IPC.linkedOpen, ref),
    reveal: (ref: LinkedFileRef): Promise<boolean> => ipcRenderer.invoke(IPC.linkedReveal, ref),
    // Served by the main process, with this run's key (which a website embedded in a page
    // doesn't have).
    previewUrl: (ref: LinkedFileRef): string => {
      previewKey ??= String(ipcRenderer.sendSync(IPC.linkedPreviewKey));
      const query = new URLSearchParams({ ref: JSON.stringify(ref), key: previewKey });
      return `ws-file://linked/?${query.toString()}`;
    },
    folders: (): Promise<Record<string, string>> => ipcRenderer.invoke(IPC.linkedFolders),
    chooseFolder: (name: string): Promise<string | null> =>
      ipcRenderer.invoke(IPC.linkedFolderChoose, name),
    forgetFolder: (name: string): Promise<void> => ipcRenderer.invoke(IPC.linkedFolderForget, name),
  },
  links: {
    backlinks: (
      pageId: string,
    ): Promise<
      {
        id: string;
        title: string;
        icon: string | null;
        databaseId: string | null;
        blockId: string | null;
        kind: string;
        snippet: string;
      }[]
    > => ipcRenderer.invoke(IPC.backlinks, pageId),
    upcoming: (): Promise<
      {
        pageId: string;
        blockId: string | null;
        fireAt: number;
        text: string;
        pageTitle: string;
      }[]
    > => ipcRenderer.invoke(IPC.remindersUpcoming),
    events: (from: string, to: string): Promise<UpcomingEvent[]> =>
      ipcRenderer.invoke(IPC.eventsUpcoming, from, to),
    myTasks: (userId: string, includeDone: boolean): Promise<MyTask[]> =>
      ipcRenderer.invoke(IPC.tasksMine, userId, includeDone),
    syncedPlaces: (syncedId: string): Promise<number> =>
      ipcRenderer.invoke(IPC.syncedPlaces, syncedId),
  },
  history: {
    list: (docId: string): Promise<{ id: number; createdAt: number; reason: string }[]> =>
      ipcRenderer.invoke(IPC.historyList, docId),
    get: (id: number): Promise<Uint8Array | null> => ipcRenderer.invoke(IPC.historyGet, id),
    snapshot: (docId: string, reason: string): Promise<number | null> =>
      ipcRenderer.invoke(IPC.historySnapshot, docId, reason),
  },
  setTheme: (theme: ThemeSource): void => ipcRenderer.send(IPC.themeSet, theme),
  updates: {
    get: (): Promise<UpdateState> => ipcRenderer.invoke(IPC.updateGet),
    check: (): void => ipcRenderer.send(IPC.updateCheck),
    install: (): void => ipcRenderer.send(IPC.updateInstall),
    setAuto: (on: boolean): void => ipcRenderer.send(IPC.updateSetAuto, on),
    onChange: (listener: (state: UpdateState) => void): Unsubscribe =>
      on(IPC.updateChanged, listener),
  },
  version: (): Promise<string> => ipcRenderer.invoke(IPC.appVersion),
  zoom: {
    get: (): Promise<number> => ipcRenderer.invoke(IPC.zoomGet),
    set: (factor: number): void => ipcRenderer.send(IPC.zoomSet, factor),
    onChange: (listener: (factor: number) => void): Unsubscribe => on(IPC.zoomChanged, listener),
  },
  onCommand: (listener: (command: string) => void): Unsubscribe => on(IPC.command, listener),
  onNavigate: (listener: (pageId: string, blockId: string | null) => void): Unsubscribe =>
    on(IPC.navigate, listener),
  openWindow: (pageId: string): void => ipcRenderer.send(IPC.windowOpen, pageId),
  exports: {
    start: (request: ExportRequest): Promise<boolean> =>
      ipcRenderer.invoke(IPC.exportStart, request),
    cancel: (): void => ipcRenderer.send(IPC.exportCancel),
    onStatus: (listener: (status: ExportStatus) => void): Unsubscribe =>
      on(IPC.exportStatus, listener),
    /** Render Mermaid sources to SVG for the main process (HTML exports). */
    onMermaid: (render: (sources: string[]) => Promise<Record<string, string>>): Unsubscribe =>
      on(IPC.exportMermaid, (sources: string[]) => {
        void render(sources).then(
          (svgs) => ipcRenderer.send(IPC.exportMermaidResult, svgs),
          () => ipcRenderer.send(IPC.exportMermaidResult, {}),
        );
      }),
    restoreBackup: (): Promise<boolean> => ipcRenderer.invoke(IPC.backupRestore),
    printReady: (): void => ipcRenderer.send(IPC.printReady),
  },
  imports: {
    start: (tree?: string, source?: string): Promise<boolean> =>
      ipcRenderer.invoke(IPC.importStart, tree, source),
    cancel: (): void => ipcRenderer.send(IPC.importCancel),
    notionCheck: (token: string): Promise<NotionCheck> =>
      ipcRenderer.invoke(IPC.importNotionCheck, token),
    notionStart: (token: string, tree?: string): Promise<boolean> =>
      ipcRenderer.invoke(IPC.importNotionStart, token, tree),
    onStatus: (listener: (status: ImportStatus) => void): Unsubscribe =>
      on(IPC.importStatus, listener),
  },
  sync: {
    status: (): Promise<SyncInfo> => ipcRenderer.invoke(IPC.syncStatus),
    onChange: (listener: (info: SyncInfo) => void): Unsubscribe => on(IPC.syncChanged, listener),
    serverInfo: (url: string): Promise<Result<SyncServerInfo>> =>
      ipcRenderer.invoke(IPC.syncServerInfo, url),
    signIn: (request: SyncSignIn): Promise<Result> => ipcRenderer.invoke(IPC.syncSignIn, request),
    workspaces: (): Promise<Result<{ id: string; name: string; role: string }[]>> =>
      ipcRenderer.invoke(IPC.syncWorkspaces),
    enable: (request: SyncEnable): Promise<Result> => ipcRenderer.invoke(IPC.syncEnable, request),
    disable: (): Promise<Result> => ipcRenderer.invoke(IPC.syncDisable),
    retry: (): void => ipcRenderer.send(IPC.syncRetry),
    syncNow: (): Promise<Result> => ipcRenderer.invoke(IPC.syncNow),
    pause: (): Promise<Result> => ipcRenderer.invoke(IPC.syncPause),
    resume: (): Promise<Result> => ipcRenderer.invoke(IPC.syncResume),
    switchServer: (
      id: string | null,
    ): Promise<Result<{ signedIn: boolean; server: string | null }>> =>
      ipcRenderer.invoke(IPC.syncServerSwitch, id),
    removeServer: (id: string): Promise<Result> => ipcRenderer.invoke(IPC.syncServerRemove, id),
    join: (request: SyncJoin): Promise<Result<{ workspace: string }>> =>
      ipcRenderer.invoke(IPC.syncJoin, request),
    remote: {
      probe: (host: string, port: number): Promise<Result<{ fingerprint: string }>> =>
        ipcRenderer.invoke(IPC.remoteProbe, host, port),
      setup: (id: string, setup: RemoteSetup): Promise<Result<{ project: string }>> =>
        ipcRenderer.invoke(IPC.remoteSetup, id, setup),
      check: (id: string): Promise<Result<RemoteServerInfo>> =>
        ipcRenderer.invoke(IPC.remoteCheck, id),
      control: (id: string, action: LocalServerAction): Promise<Result> =>
        ipcRenderer.invoke(IPC.remoteControl, id, action),
      forget: (id: string): Promise<Result<{ keyRemoved: boolean }>> =>
        ipcRenderer.invoke(IPC.remoteForget, id),
    },
    team: (request: TeamRequest): Promise<Result<unknown>> =>
      ipcRenderer.invoke(IPC.syncTeam, request),
    localServer: {
      check: (): Promise<LocalServerInfo> => ipcRenderer.invoke(IPC.localServerCheck),
      setup: (): Promise<Result<{ url: string }>> => ipcRenderer.invoke(IPC.localServerSetup),
      onProgress: (listener: (progress: LocalServerProgress) => void): Unsubscribe =>
        on(IPC.localServerProgress, listener),
      control: (action: LocalServerAction): Promise<Result> =>
        ipcRenderer.invoke(IPC.localServerControl, action),
      auto: (): Promise<ServerAuto> => ipcRenderer.invoke(IPC.localServerAutoGet),
      setAuto: (next: ServerAuto): Promise<Result<{ auto: ServerAuto; applied: boolean }>> =>
        ipcRenderer.invoke(IPC.localServerAutoSet, next),
      ssh: (): Promise<TeammatesSsh> => ipcRenderer.invoke(IPC.localServerSshGet),
      setSsh: (
        next: Omit<TeammatesSsh, 'router' | 'relay'>,
      ): Promise<Result<{ ssh: TeammatesSsh; applied: boolean }>> =>
        ipcRenderer.invoke(IPC.localServerSshSet, next),
      setRelay: (setup: RemoteSetup): Promise<Result<{ ssh: TeammatesSsh; applied: boolean }>> =>
        ipcRenderer.invoke(IPC.localServerRelaySet, setup),
      removeRelay: (): Promise<
        Result<{ ssh: TeammatesSsh; applied: boolean; command: string | null }>
      > => ipcRenderer.invoke(IPC.localServerRelayRemove),
      checkRelay: (): Promise<RelayCheck | null> => ipcRenderer.invoke(IPC.localServerRelayCheck),
    },
  },
  desktop: {
    get: (): Promise<DesktopInfo> => ipcRenderer.invoke(IPC.desktopGet),
    set: (change: DesktopChange): Promise<DesktopInfo> =>
      ipcRenderer.invoke(IPC.desktopSet, change),
    openCapture: (): void => ipcRenderer.send(IPC.captureOpen),
  },
  lock: {
    info: (): Promise<LockInfo> => ipcRenderer.invoke(IPC.lockInfo),
    onChange: (listener: (locked: boolean) => void): Unsubscribe => on(IPC.lockChanged, listener),
    unlock: (proof: LockProof): Promise<LockResult> => ipcRenderer.invoke(IPC.lockUnlock, proof),
    lockNow: (): void => ipcRenderer.send(IPC.lockNow),
    configure: (change: LockConfigure, proof: LockProof | null): Promise<LockResult> =>
      ipcRenderer.invoke(IPC.lockConfigure, change, proof),
  },
  agents: {
    status: (): Promise<LocalAgentsInfo | null> => ipcRenderer.invoke(IPC.agentsStatus),
    setEnabled: (enabled: boolean): Promise<LocalAgentsInfo | null> =>
      ipcRenderer.invoke(IPC.agentsSet, enabled),
    change: (change: LocalAgentChange): Promise<LocalAgentsInfo | null> =>
      ipcRenderer.invoke(IPC.agentsChange, change),
  },
  /** Connected apps (Integrations) on the synced workspace's server. */
  connected: {
    /**
     * Connect one's own account to an app with the browser, no developer credentials: it
     * comes back to a one-off listener on 127.0.0.1 here. Who signed in, or why it didn't.
     */
    signIn: (
      workspaceId: string,
      pluginId: string,
    ): Promise<Result<{ pluginId: string; app: string | null; account: string | null }>> =>
      ipcRenderer.invoke(IPC.connectedSignIn, workspaceId, pluginId),
  },
  automations: {
    runs: (databaseId: string, automationId: string): Promise<unknown[]> =>
      ipcRenderer.invoke(IPC.automationRuns, databaseId, automationId),
    secret: (databaseId: string, automationId: string): Promise<string> =>
      ipcRenderer.invoke(IPC.automationSecret, databaseId, automationId),
    buttonSecret: (): Promise<string> => ipcRenderer.invoke(IPC.buttonSecret),
    buttonWebhook: (request: {
      url: string;
      headers: Record<string, string>;
      body: unknown;
      label: string;
    }): void => ipcRenderer.send(IPC.buttonWebhook, request),
    buttonNotify: (request: { title: string; body: string; pageId: string | null }): void =>
      ipcRenderer.send(IPC.buttonNotify, request),
    allowWebhook: (url: string): Promise<{ ok: true } | { ok: false; error: string }> =>
      ipcRenderer.invoke(IPC.webhookAllow, url),
    webhooksAllowed: (urls: string[]): Promise<boolean[]> =>
      ipcRenderer.invoke(IPC.webhooksAllowed, urls),
  },
  ready: (): void => ipcRenderer.send(IPC.ready),
};

export type DesktopApi = typeof api;

contextBridge.exposeInMainWorld('workspace', api);
