import { fileURLToPath } from 'node:url';
import { BrowserWindow } from 'electron';
import { ipcHandle, ipcOn } from '../ipc-guard';
import {
  IPC,
  type LocalAgentChange,
  type RemoteSetup,
  type SyncEnable,
  type SyncInfo,
  type SyncSignIn,
  type TeamRequest,
} from '../../shared/ipc';
import { ServerMachines } from './machines';
import type { SyncService } from './service';

const isString = (v: unknown, max = 1000): v is string => typeof v === 'string' && v.length <= max;

const isAgentChange = (v: unknown): v is LocalAgentChange => {
  const c = v as Partial<Record<string, unknown>> | null;
  if (!c || typeof c !== 'object') return false;
  const access = c.access === 'read' || c.access === 'write';
  if (c.kind === 'add') return access && isString(c.name, 100);
  if (c.kind === 'access') return access && isString(c.id, 64);
  return c.kind === 'remove' && isString(c.id, 64);
};

const isPort = (v: unknown): v is number =>
  typeof v === 'number' && Number.isInteger(v) && v > 0 && v < 65536;
/** A host name or address (no spaces, nothing a shell or ssh option could read). */
const isHost = (v: unknown): v is string =>
  isString(v, 255) && /^[A-Za-z0-9._:[\]-]+$/.test(v) && !v.startsWith('-');
const isUser = (v: unknown): v is string =>
  isString(v, 64) && /^[A-Za-z0-9._][A-Za-z0-9._-]*$/.test(v);

export const isRemoteSetup = (v: unknown): v is RemoteSetup => {
  const r = v as Partial<RemoteSetup> | null;
  if (!r || typeof r !== 'object' || !isHost(r.host) || !isPort(r.port) || !isUser(r.username)) {
    return false;
  }
  if (!isString(r.fingerprint, 100)) return false;
  const auth = r.auth as RemoteSetup['auth'] | undefined;
  return (
    !!auth &&
    ((auth.kind === 'password' && isString(auth.password, 1000) && auth.password.length > 0) ||
      (auth.kind === 'key' && isString(auth.path, 1000) && auth.path.trim().length > 0))
  );
};

const isAction = (v: unknown) => v === 'start' || v === 'stop' || v === 'restart';

const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const UUID_ONLY = new RegExp(`^${UUID}$`);
/**
 * The team routes the renderer may call (under the synced workspace), by method. The
 * main process holds the token, so a renderer can't reach anything else with it.
 */
const TEAM_ROUTES: [RegExp, TeamRequest['method'][]][] = [
  [/^me$/, ['GET', 'PATCH']],
  [/^me\/email$/, ['GET', 'PUT']],
  // The server's public settings, and Unsplash covers through it (Phase 7 M6).
  [/^config$/, ['GET']],
  [/^unsplash\/photos\?query=[^&#]{1,300}$/, ['GET']],
  [/^unsplash\/picked$/, ['POST']],
  [/^members$/, ['GET']],
  [new RegExp(`^members/${UUID}$`), ['PATCH', 'DELETE']],
  [/^invites$/, ['GET', 'POST']],
  [new RegExp(`^invites/${UUID}$`), ['DELETE']],
  [/^groups$/, ['GET', 'POST']],
  [new RegExp(`^groups/${UUID}$`), ['PATCH', 'DELETE']],
  [new RegExp(`^groups/${UUID}/members/${UUID}$`), ['PUT', 'DELETE']],
  // Scopes (Phase 5 M3): teamspaces, private pages, sharing and moving pages.
  [/^scopes$/, ['GET']],
  [/^teamspaces$/, ['GET', 'POST']],
  [/^private$/, ['POST']],
  [new RegExp(`^scopes/${UUID}$`), ['PATCH']],
  [new RegExp(`^scopes/${UUID}/access$`), ['PUT']],
  [new RegExp(`^scopes/${UUID}/(join|leave)$`), ['POST']],
  [new RegExp(`^pages/${UUID}/(share|move)$`), ['POST']],
  // Moving a page to another of the person's workspaces (Phase 8 #31).
  [/^move-targets$/, ['GET']],
  [/^pages\/[\w-]{1,128}\/move-to-workspace$/, ['POST']],
  // The inbox (Phase 5 M6): notifications, and following pages.
  [/^notifications(\?filter=(all|mentions|unread|archived)(&before=\d{1,16})?)?$/, ['GET']],
  [/^notifications\/(read|archive)$/, ['POST']],
  [/^pages\/[\w-]{1,128}\/follow$/, ['GET', 'PUT']],
  // Requests for access (Phase 8 N4): asking, and answering.
  [/^pages\/[\w-]{1,128}\/access$/, ['GET']],
  [/^pages\/[\w-]{1,128}\/access-requests$/, ['POST']],
  [/^access-requests(\?pageId=[\w-]{1,128})?$/, ['GET']],
  [new RegExp(`^access-requests/${UUID}$`), ['GET']],
  [new RegExp(`^access-requests/${UUID}/(approve|decline)$`), ['POST']],
  // Publishing and views (Phase 5 M7).
  [/^pages\/[\w-]{1,128}\/publish$/, ['GET', 'PUT', 'DELETE']],
  [/^pages\/[\w-]{1,128}\/analytics$/, ['GET']],
  [/^pages\/[\w-]{1,128}\/views$/, ['POST']],
  // Forms (Phase 6 M2): responses, and public links.
  [/^forms\/[\w-]{1,128}\/[\w-]{1,128}\/submit$/, ['POST']],
  [/^forms\/[\w-]{1,128}\/[\w-]{1,128}\/link$/, ['GET', 'PUT', 'DELETE']],
  // Automations (Phase 6 M3): recent runs, and the webhook signing secret.
  [/^automations\/[\w-]{1,128}\/[\w-]{1,128}\/(runs|secret)$/, ['GET']],
  // Integrations (Phase 6 M5): settings, tokens.
  [/^integrations$/, ['GET', 'POST']],
  [/^integrations\/[\w-]{1,128}$/, ['PATCH', 'DELETE']],
  [/^integrations\/[\w-]{1,128}\/token$/, ['POST']],
  // Its webhook (Phase 6 M7).
  [/^integrations\/[\w-]{1,128}\/webhook$/, ['PUT', 'DELETE']],
  [/^integrations\/[\w-]{1,128}\/webhook\/(verify|resend|resume)$/, ['POST']],
  // A button's webhook and notification steps (Phase 6 M4).
  [/^buttons\/(webhook|notify|plugin)$/, ['POST']],
  [/^buttons\/secret$/, ['GET']],
  // Integrations (Phase 9): the apps the workspace turned on, and one's own connections.
  [/^plugins$/, ['GET', 'POST']],
  [new RegExp(`^plugins/${UUID}$`), ['PATCH', 'DELETE']],
  [new RegExp(`^plugins/${UUID}/connect$`), ['POST']],
  [new RegExp(`^plugins/${UUID}/connection$`), ['DELETE']],
  // Inside pages: a tool that only reads (`/`), and Quick find in one's connected apps.
  [new RegExp(`^plugins/${UUID}/run$`), ['POST']],
  [/^plugins\/search\?q=[^&#]{1,180}$/, ['GET']],
  [/^plugins\/preview$/, ['POST']],
  // An app's tools with their arguments (the developer tools, button and automation steps).
  [new RegExp(`^plugins/${UUID}/tools$`), ['GET']],
  // Connected apps, one way for every app: grouped search, hover cards, AI context, activity.
  [/^connected\/search\?q=[^&#]{1,600}(&(app|plugin)=[\w-]{1,64})*$/, ['GET']],
  [
    /^connected\/browse(\?(parent|q|app|plugin)=[^&#]{0,4200}(&(parent|q|app|plugin)=[^&#]{0,4200}){0,3})?$/,
    ['GET'],
  ],
  [/^connected\/(preview|context)$/, ['POST']],
  [/^connected\/activity(\?[\w=&-]{0,120})?$/, ['GET']],
  // Mail in the Inbox: one's Gmail and Outlook accounts (connected in Integrations).
  [/^mail\/accounts$/, ['GET']],
  [new RegExp(`^mail/accounts/${UUID}$`), ['DELETE']],
  [
    new RegExp(`^mail/threads\\?account=(all|${UUID})(&cursor=[^&#]{1,8192})?(&q=[^&#]{1,600})?$`),
    ['GET'],
  ],
  [new RegExp(`^mail/accounts/${UUID}/threads/[\\w%.~-]{1,600}$`), ['GET']],
  [new RegExp(`^mail/accounts/${UUID}/threads/[\\w%.~-]{1,600}/(reply|archive|read)$`), ['POST']],
  [new RegExp(`^mail/accounts/${UUID}/send$`), ['POST']],
  // AI apps connected to Workspace (Phase 9): one's own, and the workspace's switch.
  [/^agents$/, ['GET', 'PUT']],
  [/^agents\/connections$/, ['GET']],
  [new RegExp(`^agents/connections/${UUID}$`), ['DELETE']],
  // The person's devices for encrypted teamspaces (safety codes, revoking one).
  [/^devices$/, ['GET']],
  [new RegExp(`^devices/${UUID}$`), ['DELETE']],
];
const MAX_TEAM_BODY = 128 * 1024;

export function isTeamRequest(value: unknown): value is TeamRequest {
  const r = value as TeamRequest | null;
  // Mail's next-page cursors and Outlook's thread ids are long; each route bounds its own.
  if (!r || typeof r !== 'object' || !isString(r.path, 9000) || !isString(r.method, 10))
    return false;
  const route = TEAM_ROUTES.find(([pattern]) => pattern.test(r.path));
  if (!route || !route[1].includes(r.method)) return false;
  if (r.body === undefined) return true;
  try {
    return JSON.stringify(r.body).length <= MAX_TEAM_BODY;
  } catch {
    return false;
  }
}

export function broadcastSync(info: SyncInfo) {
  for (const window of BrowserWindow.getAllWindows()) {
    if (!window.isDestroyed()) window.webContents.send(IPC.syncChanged, info);
  }
}

/** Settings → Sync, over IPC (inputs checked: they come from the renderer). */
export function registerSyncIpc(sync: SyncService) {
  ipcHandle(IPC.syncStatus, () => sync.info());
  ipcHandle(IPC.syncServerInfo, (_e, url: unknown) =>
    isString(url, 500) ? sync.serverInfo(url) : { error: 'Invalid address' },
  );
  ipcHandle(IPC.syncSignIn, (_e, request: unknown) => {
    const r = request as SyncSignIn | null;
    const ok =
      r &&
      isString(r.server, 500) &&
      (r.kind === 'password'
        ? isString(r.email, 254) && isString(r.password)
        : r.kind === 'signup'
          ? isString(r.email, 254) &&
            isString(r.name, 100) &&
            isString(r.password) &&
            (r.invite === undefined || isString(r.invite, 200))
          : r.kind === 'sso' &&
            isString(r.provider, 32) &&
            (r.invite === undefined || isString(r.invite, 200)));
    return ok ? sync.signIn(r) : { error: 'Invalid request' };
  });
  ipcHandle(IPC.syncWorkspaces, () => sync.workspaces());
  ipcHandle(IPC.syncEnable, (_e, request: unknown) => {
    const r = request as SyncEnable | null;
    const ok =
      r &&
      ((r.mode === 'upload' && isString(r.name, 100)) ||
        ((r.mode === 'merge' || r.mode === 'replace') && isString(r.workspaceId, 64)));
    return ok ? sync.enable(r) : { error: 'Invalid request' };
  });
  ipcHandle(IPC.syncDisable, () => sync.disable());
  ipcOn(IPC.syncRetry, () => sync.retryNow());
  ipcHandle(IPC.syncNow, () => sync.syncNow());
  ipcHandle(IPC.syncPause, () => sync.pause());
  ipcHandle(IPC.syncResume, () => sync.resume());
  // Saved servers, and their machines over SSH.
  const machines = new ServerMachines(sync.servers, () => sync.refresh());
  const invalid = { error: 'Invalid request' };
  ipcHandle(IPC.syncServerSwitch, (_e, id: unknown) =>
    id === null || isString(id, 64) ? sync.switchServer(id) : invalid,
  );
  ipcHandle(IPC.syncServerRemove, (_e, id: unknown) =>
    isString(id, 64) ? sync.removeServer(id, (found) => machines.forget(found)) : invalid,
  );
  ipcHandle(IPC.syncJoin, (_e, request: unknown) => {
    const r = request as Record<string, unknown> | null;
    return r && isString(r.code, 4096) && isString(r.name, 200) && isString(r.password, 1000)
      ? sync.join({ code: r.code, name: r.name, password: r.password })
      : invalid;
  });
  ipcHandle(IPC.remoteProbe, (_e, host: unknown, port: unknown) =>
    isHost(host) && isPort(port) ? machines.probe(host, port) : invalid,
  );
  ipcHandle(IPC.remoteSetup, (_e, id: unknown, setup: unknown) =>
    isString(id, 64) && isRemoteSetup(setup) ? machines.setup(id, setup) : invalid,
  );
  ipcHandle(IPC.remoteCheck, (_e, id: unknown) =>
    isString(id, 64) ? machines.check(id) : invalid,
  );
  ipcHandle(IPC.remoteControl, (_e, id: unknown, action: unknown) =>
    isString(id, 64) && isAction(action) ? machines.control(id, action) : invalid,
  );
  ipcHandle(IPC.remoteForget, (_e, id: unknown) =>
    isString(id, 64) ? machines.forget(id) : invalid,
  );
  // AI apps on this computer: the hub's switch, and how they start the bridge.
  const agents = async (enabled?: boolean | LocalAgentChange) => {
    const found = await (
      typeof enabled === 'object' ? sync.changeLocalAgent(enabled) : sync.localAgents(enabled)
    ).catch(() => null);
    return found
      ? {
          ...found,
          command: process.execPath,
          script: fileURLToPath(new URL('./mcp.js', import.meta.url)),
          env: { ELECTRON_RUN_AS_NODE: '1' },
        }
      : null;
  };
  ipcHandle(IPC.agentsStatus, () => agents());
  ipcHandle(IPC.agentsSet, (_e, enabled: unknown) =>
    typeof enabled === 'boolean' ? agents(enabled) : null,
  );
  ipcHandle(IPC.agentsChange, (_e, change: unknown) =>
    isAgentChange(change) ? agents(change) : null,
  );
  ipcHandle(IPC.syncTeam, (_e, request: unknown) =>
    isTeamRequest(request) ? sync.team(request) : { error: 'Invalid request' },
  );
  ipcHandle(IPC.connectedSignIn, (_e, workspaceId: unknown, pluginId: unknown) =>
    isString(workspaceId, 128) && typeof pluginId === 'string' && UUID_ONLY.test(pluginId)
      ? sync.connectedSignIn(workspaceId, pluginId)
      : { error: 'Invalid request' },
  );
}
