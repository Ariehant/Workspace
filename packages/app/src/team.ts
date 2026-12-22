/**
 * The workspace's people, through the host's `TeamPlatform`: members and their roles,
 * invites, groups, and the signed-in account's profile.
 */
import type { MemberAccess, PluginCall, WorkspaceRole, WorkspaceSeat } from '@workspace/core';
import type { LinkPreview } from '@workspace/editor';
import type { DatabaseRules } from '@workspace/database';
import { useMemo } from 'react';
import type { AutomationRun, Platform, SyncInfo, TeamPlatform } from './platform';

/** One of the person's devices (a computer's hub, a browser) for encrypted teamspaces. */
export interface DeviceInfo {
  id: string;
  name: string;
  /** To compare with what the device itself shows (the same code: the same keys). */
  safetyCode: string;
  createdAt: number;
  revokedAt: number | null;
}

export interface MemberInfo {
  id: string;
  name: string;
  email: string;
  avatar: string | null;
  role: WorkspaceRole;
  /** A member's most: Editor ("edit"), Commenter ("comment") or Viewer ("view"). */
  access: MemberAccess;
  joinedAt: string;
  disabled: boolean;
}

export interface PendingInvite {
  id: string;
  email: string;
  role: InviteRole;
  access: MemberAccess;
  createdAt: string;
  expiresAt: string;
  /** Sent from a page's Share dialog: the access to it that accepting gives. */
  page?: { scopeId: string; role: ScopeRole } | null;
}

export type InviteRole = Exclude<WorkspaceRole, 'owner'>;

export type ScopeRole = 'full' | 'edit' | 'content' | 'create' | 'comment' | 'view';
export type ScopeVisibility = 'open' | 'closed' | 'private';

/** Who gets what in a scope: `user:<id>`, `group:<id>` or `workspace` (every member). */
export interface AccessEntry {
  principal: string;
  role: ScopeRole;
}

/** A scope as the server describes it (to someone with a role in it). */
export interface ScopeDetails {
  id: string;
  kind: 'teamspace' | 'private' | 'shared';
  name: string;
  treeDoc: string;
  parentId: string | null;
  inherit: boolean;
  icon: string | null;
  description: string;
  visibility: ScopeVisibility;
  joinRole: ScopeRole;
  role: ScopeRole;
  /** Who has access (not shown to guests, except where they have full access). */
  access?: AccessEntry[];
}

/** A teamspace the person can find (joined or not). */
export interface TeamspaceListing extends Omit<ScopeDetails, 'role' | 'access'> {
  /** Theirs, or `null` if they haven't joined. */
  role: ScopeRole | null;
  /** People added to it by name. */
  members: number;
  /** What everyone in the workspace gets, if anything. */
  everyone: ScopeRole | null;
}

export const SCOPE_ROLE_LABELS: Record<ScopeRole, string> = {
  full: 'Full access',
  edit: 'Can edit',
  content: 'Can edit content',
  create: 'Can create pages',
  comment: 'Can comment',
  view: 'Can view',
};

export const SCOPE_ROLE_HINTS: Record<ScopeRole, string> = {
  full: 'Edit and share with others',
  edit: 'Edit, but not share',
  content: 'Edit rows, not properties or views',
  create: 'Add pages, and edit only their own',
  comment: 'View and comment',
  view: 'View only',
};

export type ShareLinkRole = 'view' | 'comment' | 'edit';

/** A page's share link, as its sharers see it. */
export interface ShareLinkInfo {
  url: string;
  role: ShareLinkRole;
  /** When it stops working (ms), or null. */
  expiresAt: number | null;
  createdAt: number;
}

export interface CreatedInvite {
  id: string;
  email: string;
  role: InviteRole;
  access: MemberAccess;
  /** The link to send (shown once). */
  link: string;
  /**
   * The same invite as a code for the desktop app, over the server's SSH gateway (teammates
   * over SSH); null when that's off or has no address. Shown once, like the link.
   */
  code?: string | null;
  /** The server emailed it. */
  emailed: boolean;
}

export interface GroupInfo {
  id: string;
  name: string;
  members: string[];
}

export interface Profile {
  id: string;
  name: string;
  email: string;
  avatar: string | null;
}

/** What the people settings call someone (a member's access is in it). */
export const SEAT_LABELS: Record<WorkspaceSeat, string> = {
  owner: 'Owner',
  admin: 'Admin',
  editor: 'Editor',
  commenter: 'Commenter',
  viewer: 'Viewer',
  guest: 'Guest',
};

export const SEAT_HINTS: Record<WorkspaceSeat, string> = {
  owner: 'Everything, including who owns the workspace',
  admin: 'Manages members, groups and settings',
  editor: 'Creates and edits the workspace’s pages',
  commenter: 'Sees the workspace’s pages and comments on them',
  viewer: 'Sees the workspace’s pages, read-only',
  guest: 'Only sees pages shared with them',
};

/** Split pasted addresses ("a@x.io, b@x.io\nc@x.io"). */
export function parseEmails(text: string): string[] {
  return [
    ...new Set(
      text
        .split(/[\s,;]+/)
        .map((e) => e.trim().replace(/^<|>$/g, ''))
        .filter((e) => /^[^\s@]+@[^\s@]+$/.test(e))
        .map((e) => e.toLowerCase()),
    ),
  ];
}

/** An AI app connected over MCP, as its person sees it in Settings. */
export interface AgentConnectionInfo {
  id: string;
  app: string;
  workspace: { id: string; name: string };
  access: 'read' | 'write';
  createdAt: number;
  lastUsedAt: number | null;
}

/** A tool a plugin offers. */
export interface PluginToolInfo {
  name: string;
  title: string | null;
  description: string;
  /** Its arguments' JSON Schema: only from `pluginTools` (the developer tools, step editors). */
  inputSchema?: Record<string, unknown>;
  readOnly: boolean;
}

/**
 * An integration (another app's MCP server the workspace turned on), as a member sees it,
 * with their own connection to it; managers see more.
 */
export interface PluginInfo {
  id: string;
  /** The directory app it's from, or null for one added by address. */
  catalogKey: string | null;
  name: string;
  auth: 'none' | 'header' | 'oauth';
  /** `header`: the header each person's token goes in. */
  headerName: string | null;
  usableBy: 'admins' | 'members';
  /** May this person use it (connect, and use it in pages, buttons and automations)? */
  canUse: boolean;
  /** This person's connection (or, for one without sign-in, whether it's reachable). */
  status: 'new' | 'connected' | 'needs_auth' | 'failing';
  connected: boolean;
  lastError: string | null;
  connectedAt: number | null;
  tools: PluginToolInfo[];
  disabledTools: string[];
  lastUsedAt: number | null;
  /** OAuth: where to sign in (opened in a browser signed in to Workspace). */
  signInUrl?: string;
  url?: string;
  createdAt?: number;
  /** The OAuth client it signs in as (its admins', or one it registered itself). */
  oauthClient?: { clientId: string; supplied: boolean } | null;
  /** Can it be searched (the picker, `@`, Quick find)? */
  canSearch?: boolean;
  /** Who this person is signed in as (what the app says), for an app with one account. */
  account?: { email: string | null; emailVerified: boolean | null } | null;
  /** The provider whose built-in sign-in it has ("Sign in with browser"), if any. */
  builtin?: 'google' | 'microsoft' | 'github' | null;
  builtinName?: string | null;
  /** The built-in sign-in needs the desktop app here (the server isn't on this computer). */
  needsLoopback?: boolean;
  /** A mail app (Gmail, Outlook): its accounts show in the Inbox. */
  mail?: MailProvider;
  /** A mail app: this person's accounts with it (they may connect several). */
  accounts?: {
    id: string;
    email: string;
    name: string;
    status: 'connected' | 'needs_auth' | 'failing';
    lastError: string | null;
    connectedAt: number;
    emailVerified?: boolean;
  }[];
}

/** A thing in a connected app; drill-down levels also say where it is and what it allows. */
export interface ConnectedItemInfo {
  id: string;
  type: string;
  title: string;
  subtitle: string;
  url: string | null;
  path?: string[];
  parent?: string | null;
  drillable?: boolean;
  taggable?: boolean;
}

/** Things found in (or one level of) a connected app, grouped by app (`connected/search`). */
export interface ConnectedGroup {
  pluginId: string;
  app: string;
  catalogKey: string | null;
  items: ConnectedItemInfo[];
}

export interface ConnectedPreviewInfo {
  pluginId: string;
  app: string;
  catalogKey: string | null;
  item: ConnectedItemInfo;
  snippet: string | null;
}

/** One line of the connected-apps activity log. */
export interface ConnectedEventInfo {
  id: string;
  pluginId: string | null;
  app: string;
  account: string | null;
  action:
    | 'connected'
    | 'disconnected'
    | 'revoked'
    | 'refused'
    | 'needs_auth'
    | 'search'
    | 'preview'
    | 'browse'
    | 'context';
  detail: string | null;
  /** Reads in the same minute count as one line. */
  count: number;
  at: number;
  /** Who (owners and admins looking at everyone's). */
  user?: string | null;
}

export type RevokeOutcome = 'revoked' | 'unsupported' | 'failed' | 'none';

export type MailProvider = 'gmail' | 'outlook';

export interface MailAddress {
  name: string;
  email: string;
}

/** One of one's mail accounts (connected in Settings → Integrations). */
export interface MailAccountInfo {
  id: string;
  pluginId: string;
  provider: MailProvider;
  /** The mail app's name in this workspace (Gmail, Outlook). */
  appName: string;
  email: string;
  name: string;
  status: 'connected' | 'needs_auth' | 'failing';
  lastError: string | null;
  connectedAt: number;
}

export interface MailAccounts {
  accounts: MailAccountInfo[];
  /** The mail apps one may add accounts to (in Settings → Integrations). */
  apps: { pluginId: string; provider: MailProvider; name: string; signInUrl: string }[];
}

export interface MailThreadSummary {
  id: string;
  /** The account it's in. */
  account: string;
  subject: string;
  snippet: string;
  from: MailAddress[];
  date: string;
  unread: boolean;
  count: number;
}

export interface MailThreadPage {
  threads: MailThreadSummary[];
  next: string | null;
  /** Accounts that couldn't be read (the others are still shown). */
  problems: { account: string; email?: string; code: string; message: string }[];
}

export interface MailMessage {
  id: string;
  from: MailAddress;
  to: MailAddress[];
  cc: MailAddress[];
  date: string;
  subject: string;
  html: string | null;
  text: string | null;
  unread: boolean;
}

export interface MailThread {
  id: string;
  subject: string;
  messages: MailMessage[];
}

/** Something an app's search found (Quick find, "In your apps"). */
export interface IntegrationHit {
  pluginId: string;
  app: string;
  catalogKey: string | null;
  title: string;
  url: string | null;
  snippet: string | null;
  /** What it is ("issue", "Google Doc", "email"), and one line about it. */
  kind?: string;
  subtitle?: string;
}

/** An OAuth client an admin registered with an app. */
export interface OauthClientInput {
  clientId: string;
  clientSecret?: string;
}

export function teamApi(team: TeamPlatform) {
  const r = team.request.bind(team);
  return {
    /** The desktop app: sign in to an app in the system browser (built-in sign-in). */
    signInWithBrowser: team.signInWithBrowser?.bind(team),
    members: () =>
      r<{ role: WorkspaceRole; access: MemberAccess; members: MemberInfo[] }>('GET', 'members'),
    /** Change someone's role; a member's `access` makes them an Editor, Commenter or Viewer. */
    setRole: (userId: string, role: WorkspaceRole, access: MemberAccess = 'edit') =>
      r<{ ok: true }>('PATCH', `members/${userId}`, { role, access }),
    /** Remove someone, or leave (your own id). */
    remove: (userId: string) => r<{ ok: true }>('DELETE', `members/${userId}`),
    /** Pending invites: all (owners and admins), or a shared page's (its sharers). */
    invites: (scopeId?: string) =>
      r<{ invites: PendingInvite[] }>(
        'GET',
        scopeId ? `invites?scopeId=${encodeURIComponent(scopeId)}` : 'invites',
      ),
    /**
     * Invite by email. With `page` (a shared page's scope, and a role in it): people already
     * in the workspace get the page at once (`added`), others an invite that gives it.
     */
    invite: (
      emails: string[],
      role: InviteRole,
      page?: { scopeId: string; role: ScopeRole } | null,
      access: MemberAccess = 'edit',
    ) =>
      r<{ invites: CreatedInvite[]; skipped: string[]; added?: string[] }>('POST', 'invites', {
        emails,
        role,
        ...(role === 'member' ? { access } : {}),
        ...(page ? { page } : {}),
      }),
    revokeInvite: (id: string) => r<{ ok: true }>('DELETE', `invites/${id}`),
    groups: () => r<{ groups: GroupInfo[] }>('GET', 'groups'),
    createGroup: (name: string) => r<{ group: GroupInfo }>('POST', 'groups', { name }),
    renameGroup: (id: string, name: string) => r<{ ok: true }>('PATCH', `groups/${id}`, { name }),
    deleteGroup: (id: string) => r<{ ok: true }>('DELETE', `groups/${id}`),
    addToGroup: (id: string, userId: string) =>
      r<{ ok: true }>('PUT', `groups/${id}/members/${userId}`),
    removeFromGroup: (id: string, userId: string) =>
      r<{ ok: true }>('DELETE', `groups/${id}/members/${userId}`),
    // Scopes: teamspaces, sharing, moving pages between them.
    scopes: () => r<{ defaultScopeId: string | null; scopes: ScopeDetails[] }>('GET', 'scopes'),
    teamspaces: () => r<{ teamspaces: TeamspaceListing[] }>('GET', 'teamspaces'),
    createTeamspace: (input: {
      name: string;
      icon?: string | null;
      description?: string;
      visibility?: ScopeVisibility;
      joinRole?: ScopeRole;
      everyone?: ScopeRole | null;
      /** End-to-end encrypted (only where the server allows it; can't be changed later). */
      encrypted?: boolean;
    }) => r<{ scope: ScopeDetails }>('POST', 'teamspaces', input),
    // This person's devices (encrypted teamspaces): their safety codes, and revoking one.
    devices: () => r<{ devices: DeviceInfo[] }>('GET', 'devices'),
    revokeDevice: (id: string) => r<unknown>('DELETE', `devices/${id}`),
    updateScope: (
      id: string,
      change: Partial<
        Pick<ScopeDetails, 'name' | 'inherit' | 'icon' | 'description' | 'visibility' | 'joinRole'>
      >,
    ) => r<{ ok: true }>('PATCH', `scopes/${id}`, change),
    setAccess: (id: string, principal: string, role: ScopeRole | null) =>
      r<{ ok: true }>('PUT', `scopes/${id}/access`, { principal, role }),
    /** Everyone who can see a scope's pages (for the online check). */
    scopePeople: (id: string) =>
      r<{ people: { id: string; name: string; avatar: string | null }[] }>(
        'GET',
        `scopes/${id}/people`,
      ),
    joinTeamspace: (id: string) => r<{ ok: true }>('POST', `scopes/${id}/join`),
    leaveTeamspace: (id: string) => r<{ ok: true }>('POST', `scopes/${id}/leave`),
    /** Make a page its own scope (to share it), from scope `from` where it is now. */
    sharePage: (pageId: string, from: string) =>
      r<{ scope: ScopeDetails }>('POST', `pages/${pageId}/share`, { scope: from }),
    movePage: (pageId: string, from: string, to: string, parentId: string | null) =>
      r<{ ok: true }>('POST', `pages/${pageId}/move`, { from, to, parentId }),
    // Requests for access (Phase 8 N4): asking for a page you can't open, and answering.
    pageAccess: (pageId: string) => r<PageAccess>('GET', `pages/${pageId}/access`),
    requestAccess: (pageId: string, role: RequestedRole, message: string) =>
      r<{ request: OwnAccessRequest }>('POST', `pages/${pageId}/access-requests`, {
        role,
        message,
      }),
    accessRequests: (pageId?: string) =>
      r<{ requests: AccessRequestInfo[] }>(
        'GET',
        pageId ? `access-requests?pageId=${encodeURIComponent(pageId)}` : 'access-requests',
      ),
    accessRequest: (id: string) =>
      r<{ request: AccessRequestInfo }>('GET', `access-requests/${id}`),
    approveRequest: (id: string, role: RequestedRole) =>
      r<{ request: AccessRequestInfo }>('POST', `access-requests/${id}/approve`, { role }),
    declineRequest: (id: string) =>
      r<{ request: AccessRequestInfo }>('POST', `access-requests/${id}/decline`),
    me: async () => (await r<{ user: Profile }>('GET', 'me')).user,
    updateMe: async (change: { name?: string; avatar?: string | null }) =>
      (await r<{ user: Profile }>('PATCH', 'me', change)).user,
    /** Emails about unread notifications (Phase 6 M7), and whether the server sends any. */
    emailSettings: () => r<EmailSettings>('GET', 'me/email'),
    setEmailDigest: (digest: EmailDigest) => r<EmailSettings>('PUT', 'me/email', { digest }),
    // Moving a page to another workspace (Phase 8 #31): into your private pages there.
    moveTargets: async () =>
      (await r<{ workspaces: { id: string; name: string }[] }>('GET', 'move-targets')).workspaces,
    moveToWorkspace: (pageId: string, to: string) =>
      r<{ workspaceId: string; pageId: string }>(
        'POST',
        `pages/${encodeURIComponent(pageId)}/move-to-workspace`,
        { to },
      ),
    // Share links (Phase 8 N8): open to whoever signs in with the link.
    shareLink: (pageId: string) => r<{ link: ShareLinkInfo | null }>('GET', `pages/${pageId}/link`),
    makeShareLink: (pageId: string, role: ShareLinkRole, days: number | null) =>
      r<{ link: ShareLinkInfo }>('PUT', `pages/${pageId}/link`, { role, days }),
    removeShareLink: (pageId: string) => r<{ ok: true }>('DELETE', `pages/${pageId}/link`),
    // Publishing (Phase 5 M7).
    published: (pageId: string) =>
      r<{ published: PublishedPage | null; suggestedSlug: string }>(
        'GET',
        `pages/${pageId}/publish`,
      ),
    publish: (pageId: string, settings: PublishSettings) =>
      r<{ published: PublishedPage }>('PUT', `pages/${pageId}/publish`, settings),
    unpublish: (pageId: string) => r<{ published: null }>('DELETE', `pages/${pageId}/publish`),
    // Views (people who opened it, and public visitors).
    analytics: (pageId: string) =>
      r<{ views: number; viewers: number; days: { day: string; views: number }[] }>(
        'GET',
        `pages/${pageId}/analytics`,
      ),
    view: (pageId: string) => r<{ ok: true }>('POST', `pages/${pageId}/views`),
    // Forms (Phase 6 M2): responses, written by the server; public links.
    submitForm: (databaseId: string, viewId: string, answers: Record<string, unknown>) =>
      r<{ rowId: string }>('POST', `forms/${databaseId}/${viewId}/submit`, { answers }),
    formLink: (databaseId: string, viewId: string) =>
      r<{ link: string | null }>('GET', `forms/${databaseId}/${viewId}/link`),
    newFormLink: (databaseId: string, viewId: string) =>
      r<{ link: string | null }>('PUT', `forms/${databaseId}/${viewId}/link`),
    removeFormLink: (databaseId: string, viewId: string) =>
      r<{ link: string | null }>('DELETE', `forms/${databaseId}/${viewId}/link`),
    // Row and field rules of a database: kept and enforced by the server.
    databaseRules: (databaseId: string) =>
      r<{ rules: DatabaseRules | null; restricted: boolean; canManage: boolean }>(
        'GET',
        `databases/${databaseId}/rules`,
      ),
    setDatabaseRules: (databaseId: string, rules: DatabaseRules) =>
      r<{ rules: DatabaseRules | null }>('PUT', `databases/${databaseId}/rules`, rules),
    // Automations (Phase 6 M3): recent runs, and the webhook signing secret.
    automationRuns: (databaseId: string, automationId: string) =>
      r<{ runs: AutomationRun[] }>('GET', `automations/${databaseId}/${automationId}/runs`),
    automationSecret: (databaseId: string, automationId: string) =>
      r<{ secret: string }>('GET', `automations/${databaseId}/${automationId}/secret`),
    // A button's webhook and notification steps (Phase 6 M4), as the person who pressed it.
    buttonWebhook: (request: {
      docId: string;
      pageId: string | null;
      url: string;
      headers: Record<string, string>;
      data: unknown;
      label: string;
    }) => r<{ queued: boolean }>('POST', 'buttons/webhook', request),
    buttonNotify: (request: {
      docId: string;
      pageId: string | null;
      people: string[];
      message: string;
      label: string;
    }) => r<{ sent: number }>('POST', 'buttons/notify', request),
    buttonSecret: () => r<{ secret: string }>('GET', 'buttons/secret'),
    // A button's plugin step: the tool's answer (written where the step says by the server).
    buttonPlugin: (request: PluginCall & { docId: string; pageId: string | null; label: string }) =>
      r<{ text: string; structured: unknown }>('POST', 'buttons/plugin', request),
    // Integrations: other apps' MCP servers (owners and admins turn them on; each person
    // connects their own account).
    plugins: () =>
      r<{
        plugins: PluginInfo[];
        canManage: boolean;
        redirectUrl: string;
        /** Where mail apps' sign-in comes back (registered with Google or Microsoft). */
        mailRedirectUrl?: string;
        /** Providers the server has built-in sign-in for. */
        builtinProviders?: string[];
      }>('GET', 'plugins'),
    createPlugin: (body: {
      catalogKey?: string;
      name?: string;
      url?: string;
      auth?: 'none' | 'header' | 'oauth';
      headerName?: string;
      usableBy?: 'admins' | 'members';
      oauthClient?: OauthClientInput;
    }) => r<PluginInfo>('POST', 'plugins', body),
    updatePlugin: (
      id: string,
      body: {
        name?: string;
        url?: string;
        usableBy?: 'admins' | 'members';
        disabledTools?: string[];
        oauthClient?: OauthClientInput | null;
      },
    ) => r<PluginInfo>('PATCH', `plugins/${id}`, body),
    deletePlugin: (id: string) => r<{ ok: true }>('DELETE', `plugins/${id}`),
    /**
     * Connect one's own account: a pasted token (bring your own); or an address to sign in at
     * (`browser`: the built-in sign-in; `desktopPort`: back to the desktop's listener).
     */
    connectPlugin: (
      id: string,
      how?: string | { token?: string; browser?: boolean; desktopPort?: number },
    ) =>
      r<PluginInfo | { authorizationUrl: string }>(
        'POST',
        `plugins/${id}/connect`,
        typeof how === 'string' ? { token: how } : (how ?? {}),
      ),
    /** Disconnect & revoke: the app is told to forget the sign-in where it can. */
    disconnectPlugin: (id: string) =>
      r<{ ok: true; revoked?: RevokeOutcome }>('DELETE', `plugins/${id}/connection`),
    /** The desktop app hands over a sign-in's code its loopback listener got back. */
    loopbackFinish: (state: string, code: string) =>
      r<{ ok: true; pluginId: string; app: string; account: string | null }>(
        'POST',
        'plugins/oauth/loopback-finish',
        { state, code },
      ),
    /** An app's tools with their arguments' schemas (developer tools, step editors). */
    pluginTools: (id: string) => r<{ tools: PluginToolInfo[] }>('GET', `plugins/${id}/tools`),
    /** Search one's connected apps at once, grouped by app (the picker, `@`). */
    connectedSearch: (q: string, filter: { app?: string; plugin?: string } = {}) => {
      const params = new URLSearchParams({ q });
      if (filter.app) params.set('app', filter.app);
      if (filter.plugin) params.set('plugin', filter.plugin);
      return r<{
        groups: ConnectedGroup[];
        failed: { pluginId: string; app: string; message: string }[];
      }>('GET', `connected/search?${params}`);
    },
    /** Drill-down: each app's first level (no `parent`), or what is under a thing. */
    connectedBrowse: (
      parent: string | null,
      filter: { app?: string; plugin?: string } = {},
      q = '',
    ) => {
      const params = new URLSearchParams();
      if (parent) params.set('parent', parent);
      if (q.trim()) params.set('q', q.trim());
      if (filter.app) params.set('app', filter.app);
      if (filter.plugin) params.set('plugin', filter.plugin);
      return r<{
        groups: ConnectedGroup[];
        failed: { pluginId: string; app: string; message: string }[];
      }>('GET', `connected/browse${params.size ? `?${params}` : ''}`);
    },
    /** A found thing (`id`) or a pasted link an app owns (`url`), as a hover card. */
    connectedPreview: (ref: { id?: string; url?: string }) =>
      r<{ preview: ConnectedPreviewInfo | null }>('POST', 'connected/preview', ref),
    /** The activity log: one's own, or (owners and admins) everyone's. */
    connectedActivity: (options: { everyone?: boolean; before?: number } = {}) => {
      const params = new URLSearchParams();
      if (options.everyone) params.set('everyone', 'true');
      if (options.before) params.set('before', String(options.before));
      return r<{ canSeeEveryone: boolean; events: ConnectedEventInfo[] }>(
        'GET',
        `connected/activity${params.size ? `?${params}` : ''}`,
      );
    },
    /** Run a tool that only reads, as oneself: its answer, and as Markdown for a page. */
    runIntegration: (id: string, tool: string, args: Record<string, unknown>) =>
      r<{ text: string; structured: unknown; markdown: string }>('POST', `plugins/${id}/run`, {
        tool,
        arguments: args,
      }),
    /** A link's preview from the connected app it belongs to (null when none can read it). */
    integrationPreview: (url: string) =>
      r<{ preview: LinkPreview | null }>('POST', 'plugins/preview', { url }),
    /** Quick find in one's connected apps (those that can search). */
    searchIntegrations: (q: string, pluginId?: string) =>
      r<{
        results: IntegrationHit[];
        failed: { pluginId: string; app: string; message: string }[];
      }>(
        'GET',
        `plugins/search?q=${encodeURIComponent(q)}${pluginId ? `&plugin=${encodeURIComponent(pluginId)}` : ''}`,
      ),
    // Mail in the Inbox: one's Gmail and Outlook accounts (connected in Integrations).
    mailAccounts: () => r<MailAccounts>('GET', 'mail/accounts'),
    disconnectMailAccount: (id: string) =>
      r<{ ok: true; revoked?: RevokeOutcome }>('DELETE', `mail/accounts/${id}`),
    /** An account's inbox, or (`all`) every account's at once, newest first. */
    mailThreads: (account: string, options: { cursor?: string | null; q?: string } = {}) => {
      const params = new URLSearchParams({ account });
      if (options.cursor) params.set('cursor', options.cursor);
      if (options.q?.trim()) params.set('q', options.q.trim());
      return r<MailThreadPage>('GET', `mail/threads?${params}`);
    },
    mailThread: (account: string, thread: string) =>
      r<{ thread: MailThread }>(
        'GET',
        `mail/accounts/${account}/threads/${encodeURIComponent(thread)}`,
      ),
    mailReply: (account: string, thread: string, text: string, all = false) =>
      r<{ ok: true }>(
        'POST',
        `mail/accounts/${account}/threads/${encodeURIComponent(thread)}/reply`,
        { text, all },
      ),
    mailArchive: (account: string, thread: string) =>
      r<{ ok: true }>(
        'POST',
        `mail/accounts/${account}/threads/${encodeURIComponent(thread)}/archive`,
        {},
      ),
    mailMarkRead: (account: string, thread: string, read: boolean) =>
      r<{ ok: true }>(
        'POST',
        `mail/accounts/${account}/threads/${encodeURIComponent(thread)}/read`,
        { read },
      ),
    mailSend: (
      account: string,
      message: { to: string; cc?: string; subject: string; text: string },
    ) => r<{ ok: true }>('POST', `mail/accounts/${account}/send`, message),
    // AI apps over MCP: where they connect, one's own connections, and the workspace's switch.
    mcpUrl: async () => (await r<{ mcpUrl?: string }>('GET', 'config')).mcpUrl ?? null,
    /** The server's public settings (what it allows). */
    config: () => r<{ e2eTeamspaces?: boolean }>('GET', 'config'),
    agentConnections: () => r<{ connections: AgentConnectionInfo[] }>('GET', 'agents/connections'),
    disconnectAgent: (id: string) => r<{ ok: true }>('DELETE', `agents/connections/${id}`),
    agentsAllowed: () => r<{ allowed: boolean; canChange: boolean }>('GET', 'agents'),
    setAgentsAllowed: (allowed: boolean) => r<{ allowed: boolean }>('PUT', 'agents', { allowed }),
    // Integrations (Phase 6 M5): settings (owners and admins), and the list (members).
    integrations: () => r<{ integrations: IntegrationInfo[] }>('GET', 'integrations'),
    createIntegration: (body: { name: string; icon?: string | null }) =>
      r<{ integration: IntegrationInfo; token: string }>('POST', 'integrations', body),
    updateIntegration: (
      id: string,
      body: {
        name?: string;
        icon?: string | null;
        capabilities?: Partial<IntegrationCapabilities>;
      },
    ) => r<{ integration: IntegrationInfo }>('PATCH', `integrations/${id}`, body),
    rotateIntegrationToken: (id: string) =>
      r<{ token: string }>('POST', `integrations/${id}/token`),
    deleteIntegration: (id: string) => r<{ ok: true }>('DELETE', `integrations/${id}`),
    // Its webhook (Phase 6 M7): a new URL is sent a token, pasted back to verify it.
    setWebhook: (id: string, body: { url: string; events: string[] }) =>
      r<{ webhook: IntegrationWebhook }>('PUT', `integrations/${id}/webhook`, body),
    verifyWebhook: (id: string, token: string) =>
      r<{ webhook: IntegrationWebhook }>('POST', `integrations/${id}/webhook/verify`, { token }),
    resendWebhookToken: (id: string) =>
      r<{ ok: true }>('POST', `integrations/${id}/webhook/resend`),
    resumeWebhook: (id: string) =>
      r<{ webhook: IntegrationWebhook }>('POST', `integrations/${id}/webhook/resume`),
    removeWebhook: (id: string) => r<{ ok: true }>('DELETE', `integrations/${id}/webhook`),
  };
}

/** What may be asked for: the rest is for the people who share to decide. */
export type RequestedRole = 'view' | 'comment' | 'edit';
export const REQUESTED_ROLES: readonly RequestedRole[] = ['view', 'comment', 'edit'];

/** Your own request, as you see it. */
export interface OwnAccessRequest {
  id: string;
  role: RequestedRole;
  status: 'pending' | 'approved' | 'declined';
  createdAt: number;
  decidedAt: number | null;
}

/** A request, as the people who can share the page see it. */
export interface AccessRequestInfo extends OwnAccessRequest {
  pageId: string;
  requesterId: string;
  message: string;
  decidedBy: string | null;
}

/** Whether you can open a page (and, if not, whether you asked). */
export type PageAccess =
  | { exists: false }
  | { exists: true; readable: true }
  | { exists: true; readable: false; request: OwnAccessRequest | null };

export interface PublishSettings {
  slug: string;
  includeSubpages: boolean;
  allowIndexing: boolean;
  /** Visitors may copy it into a workspace of theirs (signed in, on this server). */
  allowDuplicate: boolean;
  title: string;
  description: string;
}

/** A page on the web, at `url`. */
export interface PublishedPage extends PublishSettings {
  pageId: string;
  url: string;
  publishedAt: number;
}

/** What an integration may do through the API. */
export interface IntegrationCapabilities {
  readContent: boolean;
  updateContent: boolean;
  insertContent: boolean;
  readComments: boolean;
  insertComments: boolean;
  userInfo: 'none' | 'noEmail' | 'email';
}

/** An integration (its settings only for owners and admins). */
export interface IntegrationInfo {
  /** Its bot's id (shared with as `user:<id>`). */
  id: string;
  name: string;
  icon: string | null;
  capabilities?: IntegrationCapabilities;
  createdAt?: number;
  /** The token's last characters. */
  tokenHint?: string | null;
  lastUsedAt?: number | null;
  /** Its webhook subscription (owners and admins). */
  webhook?: IntegrationWebhook | null;
}

/** An integration's webhook subscription, as settings show it. */
export interface IntegrationWebhook {
  url: string;
  events: string[];
  verified: boolean;
  paused: boolean;
  failingSince: number | null;
  lastError: string | null;
}

/** The events a webhook may ask for (Notion's), by group. */
export const WEBHOOK_EVENT_GROUPS: [string, string[]][] = [
  [
    'Pages',
    [
      'page.created',
      'page.properties_updated',
      'page.content_updated',
      'page.moved',
      'page.deleted',
      'page.undeleted',
      'page.locked',
      'page.unlocked',
    ],
  ],
  ['Databases', ['database.created', 'database.schema_updated', 'database.deleted']],
  ['Comments', ['comment.created', 'comment.updated', 'comment.deleted']],
];

/** When to email about unread notifications. */
export type EmailDigest = 'mentions' | 'daily' | 'never';

export interface EmailSettings {
  digest: EmailDigest;
  /** False when the server has no mail server set up. */
  available: boolean;
}

export type TeamApi = ReturnType<typeof teamApi>;

/**
 * The team API when there's a server to ask: always on the web, on the desktop while it
 * syncs this workspace.
 */
export function useTeam(platform: Platform, sync: SyncInfo | null): TeamApi | null {
  const available = !!platform.team && (!platform.sync || sync?.mode === 'on');
  const { team } = platform;
  return useMemo(() => (available && team ? teamApi(team) : null), [available, team]);
}

/** Shrink a picture to a square `size` px avatar, as a small `data:` URL. */
export async function avatarFromFile(file: Blob, size = 96): Promise<string> {
  const bitmap = await createImageBitmap(file);
  const side = Math.min(bitmap.width, bitmap.height);
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const g = canvas.getContext('2d')!;
  g.imageSmoothingQuality = 'high';
  // The middle square of the picture.
  g.drawImage(
    bitmap,
    (bitmap.width - side) / 2,
    (bitmap.height - side) / 2,
    side,
    side,
    0,
    0,
    size,
    size,
  );
  bitmap.close();
  const webp = canvas.toDataURL('image/webp', 0.85);
  return webp.startsWith('data:image/webp') ? webp : canvas.toDataURL('image/png');
}
