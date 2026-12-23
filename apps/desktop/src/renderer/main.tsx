import {
  App,
  type AppCommand,
  type AutomationRun,
  type Platform,
  type TeamMethod,
  type UnsplashPhoto,
} from '@workspace/app';
import { parseNotification, type PresenceHandlers } from '@workspace/core';
import '@workspace/editor/editor.css';
import '@workspace/ui/styles.css';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';

const api = window.workspace;
/** Which kinds show as system notifications (the main process reads it too). */
const SYSTEM_KINDS = 'notifications.desktop';

/** Presence: one handler per doc this window shows (the app keeps one awareness each). */
const presenceHandlers = new Map<string, PresenceHandlers>();
api.presence.onUpdate((docId, update) => presenceHandlers.get(docId)?.onUpdate(update));
api.presence.onRejoin(() => {
  for (const handlers of presenceHandlers.values()) handlers.onRejoin();
});

const platform: Platform = {
  transport: {
    open: api.docs.open,
    push: api.docs.push,
    close: api.docs.close,
    subscribe: api.docs.onUpdate,
    presence: {
      join: (docId, handlers) => {
        presenceHandlers.set(docId, handlers);
        api.presence.join(docId);
        return {
          send: (update) => api.presence.send(docId, update),
          leave: () => {
            if (presenceHandlers.get(docId) === handlers) presenceHandlers.delete(docId);
            api.presence.leave(docId);
          },
        };
      },
    },
  },
  getSetting: api.settings.get,
  setSetting: api.settings.set,
  setTheme: api.setTheme,
  zoom: api.zoom,
  about: {
    appVersion: api.version,
    serverVersion: async () => {
      const { server } = await api.sync.status();
      if (!server) return null;
      const info = await api.sync.serverInfo(server);
      return 'ok' in info ? (info.ok.version ?? null) : null;
    },
    updates: api.updates,
  },
  onCommand: (listener) => api.onCommand((command) => listener(command as AppCommand)),
  onNavigate: (listener) => api.onNavigate(listener),
  openWindow: (pageId) => api.openWindow(pageId),
  search: (query, options) => api.search(query, options),
  locatePage: (id) => api.locatePage(id),
  getUser: () => api.user(),
  ready: api.ready,
  importFile: async (file) =>
    api.files.import(new Uint8Array(await file.arrayBuffer()), file.name, file.type),
  fileUrl: (id) => `ws-file://${id}`,
  openFile: (id) => void api.files.open(id),
  linkPreview: (url) => api.linkPreview(url),
  // Served by the main process: files granted on this computer only.
  linkedFiles: api.linkedFiles,
  backlinks: (id) => api.links.backlinks(id),
  upcoming: () => api.links.upcoming(),
  upcomingEvents: (from, to) => api.links.events(from, to),
  myTasks: (userId, includeDone) => api.links.myTasks(userId, includeDone),
  onlineCheck: {
    ping: (docId, manual) => api.presence.ping(docId, manual),
    onAcked: (listener) => api.presence.onAcked(listener),
    onPinged: (listener) => api.presence.onPinged(listener),
  },
  syncedPlaces: (id) => api.links.syncedPlaces(id),
  listVersions: (docId) => api.history.list(docId),
  getVersion: (id) => api.history.get(id),
  snapshot: (docId, reason) => api.history.snapshot(docId, reason),
  startExport: (request) => api.exports.start(request),
  cancelExport: () => api.exports.cancel(),
  onExportStatus: (listener) => api.exports.onStatus(listener),
  provideDiagrams: (render) => api.exports.onMermaid(render),
  restoreBackup: () => api.exports.restoreBackup(),
  printReady: () => api.exports.printReady(),
  startImport: (tree, source) => api.imports.start(tree, source),
  cancelImport: () => api.imports.cancel(),
  onImportStatus: (listener) => api.imports.onStatus(listener),
  notion: {
    check: (token) => api.imports.notionCheck(token),
    start: (token, tree) => api.imports.notionStart(token, tree),
  },
  sync: api.sync,
  localAgents: api.agents,
  desktop: api.desktop,
  lock: api.lock,
  // Encrypted teamspaces go through the local hub; its state comes with the sync status.
  e2e: {
    get: async () => (await api.sync.status()).e2e ?? null,
    onChange: (listener) => api.sync.onChange((info) => listener(info.e2e ?? null)),
  },
  // The scopes come with the sync status (from the server's last `access`).
  scopes: {
    get: async () => (await api.sync.status()).scopes,
    onChange: (listener) => api.sync.onChange((info) => listener(info.scopes)),
  },
  // The server's notifications (while syncing), relayed by the main process.
  notifications: {
    onNotification: (listener) =>
      api.notifications.on((n) => {
        const parsed = parseNotification(JSON.stringify(n));
        if (parsed) listener(parsed);
      }),
    onOpen: (listener) =>
      api.notifications.onOpen((n) => {
        const parsed = parseNotification(JSON.stringify(n));
        if (parsed) listener(parsed);
      }),
    systemKinds: {
      get: async () => (await api.settings.get<Record<string, boolean>>(SYSTEM_KINDS)) ?? {},
      set: (kinds) => api.settings.set(SYSTEM_KINDS, kinds),
    },
  },
  // Run here while this workspace isn't synced (the app asks the server otherwise).
  automations: {
    runs: async (databaseId, automationId) =>
      (await api.automations.runs(databaseId, automationId)) as AutomationRun[],
    secret: api.automations.secret,
    buttonSecret: api.automations.buttonSecret,
    buttonWebhook: api.automations.buttonWebhook,
    buttonNotify: api.automations.buttonNotify,
    allowWebhook: api.automations.allowWebhook,
    webhooksAllowed: api.automations.webhooksAllowed,
  },
  // Unsplash covers, through the server this workspace syncs with (when it has a key).
  unsplash: {
    enabled: async () => {
      const result = await api.sync.team({ method: 'GET', path: 'config' });
      return 'ok' in result && (result.ok as { unsplash?: boolean }).unsplash === true;
    },
    search: async (query) => {
      const result = await api.sync.team({
        method: 'GET',
        path: `unsplash/photos?query=${encodeURIComponent(query)}`,
      });
      if ('error' in result) throw new Error(result.error);
      return (result.ok as { photos: UnsplashPhoto[] }).photos;
    },
    picked: async (photo) => {
      await api.sync.team({
        method: 'POST',
        path: 'unsplash/picked',
        body: { downloadLocation: photo.downloadLocation },
      });
    },
  },
  // Works while this workspace syncs (the app only offers it then).
  team: {
    request: async <T,>(method: TeamMethod, path: string, body?: unknown): Promise<T> => {
      const result = await api.sync.team({ method, path, body });
      if ('error' in result) throw new Error(result.error);
      return result.ok as T;
    },
    // The built-in sign-in: the browser comes back to a one-off listener on 127.0.0.1 here.
    signInWithBrowser: async (pluginId: string) => {
      const { workspace } = await api.sync.status();
      if (!workspace) throw new Error('Sync this workspace with a server first.');
      const result = await api.connected.signIn(workspace.id, pluginId);
      if ('error' in result) throw new Error(result.error);
      return { app: result.ok.app ?? '', account: result.ok.account };
    },
  },
};

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App platform={platform} />
  </StrictMode>,
);
