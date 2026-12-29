/**
 * Settings → Integrations: Workspace and other apps, both ways, as ChatGPT's and Claude's
 * connectors work.
 *
 * - **Your apps**: the apps the workspace turned on (GitHub, Slack, Linear, Notion…), each
 *   connected with one's own account: "Sign in with browser" (the app's sign-in, with no
 *   developer credentials), or (folded away, Advanced) one's own OAuth app or token. Owners and
 *   admins turn apps on from the directory (or any MCP server by its address), and choose who
 *   may use each and which of its tools. Connected apps' tools work in buttons and
 *   automations, as the person who connected.
 * - **Mail apps** (Gmail, Outlook) are connected here too, as many accounts as one likes; their
 *   mail shows in the Inbox, which sends people here to add or remove an account.
 * - **Activity**: sign-ins, disconnects and revokes, and when apps' data was read.
 * - **Use Workspace in AI apps**: the address to give ChatGPT, Claude…, and the connected
 *   apps (`AiAppsPanel`).
 * - **For developers**: API integrations, tokens and webhooks for one's own scripts.
 */
import {
  INTEGRATION_CATALOG,
  SUITE_NAMES,
  catalogApp,
  formatDateTime,
  type CatalogApp,
  type IntegrationSuite,
} from '@workspace/core';
import { Button, SegmentedTabs, cn } from '@workspace/ui';
import {
  BadgeCheck,
  Check,
  ExternalLink,
  Globe,
  Mail,
  Plus,
  RefreshCw,
  Search,
  Settings2,
  Trash2,
  Unplug,
} from 'lucide-react';
import { useCallback, useEffect, useState, type ReactNode } from 'react';
import { connectedApps } from './connected-apps';
import { AiAppsPanel } from './ai-apps-settings';
import { IntegrationsPanel as ApiIntegrationsPanel } from './integrations-settings';
import { CATEGORIES, categoryOf, type Category } from './integration-categories';
import { IntegrationTile } from './integration-tile';
import { ActivityPanel } from './integrations-activity';
import { DeveloperTools } from './integrations-dev-tools';
import type { OauthClientInput, PluginInfo, RevokeOutcome, TeamApi } from './team';

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

const field =
  'h-8 min-w-0 rounded border border-line bg-transparent px-2 text-sm text-fg outline-none focus:border-accent';

/** Open a sign-in (in this browser; the desktop app, the default browser). */
const openSignIn = (url: string) => window.open(url, '_blank', 'noopener');

export function IntegrationsSettings({ team }: { team: TeamApi }) {
  const [canManage, setCanManage] = useState(false);
  useEffect(() => {
    let live = true;
    team
      .members()
      .then((list) => live && setCanManage(list.role === 'owner' || list.role === 'admin'))
      .catch(() => {});
    return () => {
      live = false;
    };
  }, [team]);
  return (
    <div className="flex flex-col" data-testid="integrations-settings">
      <Section title="Apps">
        <YourApps team={team} />
      </Section>
      <Section title="Activity">
        <ActivityPanel team={team} />
      </Section>
      <Section title="Use Workspace in AI apps">
        <AiAppsPanel team={team} />
      </Section>
      <Section title="For developers" last>
        {canManage ? (
          <>
            <p className="px-4 pt-1 text-sm text-muted">
              API integrations: tokens and webhooks for your own scripts and services.
            </p>
            <ApiIntegrationsPanel team={team} />
          </>
        ) : (
          <p className="px-4 py-3 text-sm text-faint">
            Owners and admins make API tokens and webhooks for the workspace.
          </p>
        )}
      </Section>
    </div>
  );
}

function Section({
  title,
  last,
  children,
}: {
  title: string;
  last?: boolean;
  children: ReactNode;
}) {
  return (
    <section className={last ? '' : 'border-b border-line'}>
      <h3 className="px-4 pt-4 text-sm font-semibold">{title}</h3>
      {children}
    </section>
  );
}

const STATUS: Record<PluginInfo['status'], { text: string; className: string }> = {
  new: { text: 'Not connected', className: 'text-muted' },
  connected: { text: 'Connected', className: 'text-success' },
  needs_auth: { text: 'Connect again', className: 'text-danger' },
  failing: { text: 'Can’t reach it', className: 'text-danger' },
};

/** A status as a small pill (its colour, faintly behind it). */
const pill =
  'inline-flex shrink-0 items-center rounded-full px-1.5 py-px text-[11px] font-medium bg-current/10';

/** Cards while the list loads. */
function LoadingCards() {
  return (
    <div
      className="grid grid-cols-1 gap-2 sm:grid-cols-2"
      aria-hidden
      data-testid="integrations-loading"
    >
      {[0, 1, 2, 3].map((i) => (
        <div key={i} className="flex items-center gap-3 rounded-lg p-3">
          <span className="ws-skeleton size-10 shrink-0 rounded-[10px]" />
          <span className="flex flex-1 flex-col gap-1.5">
            <span className="ws-skeleton h-3 w-1/3" />
            <span className="ws-skeleton h-2.5 w-2/3" />
          </span>
        </div>
      ))}
    </div>
  );
}

function YourApps({ team }: { team: TeamApi }) {
  const [plugins, setPlugins] = useState<PluginInfo[] | null>(null);
  const [canManage, setCanManage] = useState(false);
  const [redirectUrl, setRedirectUrl] = useState('');
  const [mailRedirectUrl, setMailRedirectUrl] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  // A sign-in under way: the app, and (mail) how many accounts it had.
  const [waiting, setWaiting] = useState<{ id: string; accounts: number } | null>(null);
  const [adding, setAdding] = useState<CatalogApp | 'custom' | null>(null);
  const [builtinProviders, setBuiltinProviders] = useState<string[]>([]);
  const [notice, setNotice] = useState<string | null>(null);
  const [find, setFind] = useState('');
  const [category, setCategory] = useState<Category | 'all'>('all');
  // Browse (the directory) or Your apps: chosen once the list is in (Browse while none are on).
  const [tab, setTab] = useState<'browse' | 'yours' | null>(null);
  /** Does the server have the built-in sign-in for this directory app? */
  const builtinFor = (a: CatalogApp) =>
    !!a.builtin && builtinProviders.includes(a.builtin.provider);

  const load = useCallback(
    () =>
      team.plugins().then(
        (r) => {
          setPlugins(r.plugins);
          connectedApps(team).set(r.plugins);
          setCanManage(r.canManage);
          setRedirectUrl(r.redirectUrl);
          setMailRedirectUrl(r.mailRedirectUrl ?? r.redirectUrl);
          setBuiltinProviders(r.builtinProviders ?? []);
          // The first time: Browse while no app is on (for those who turn them on).
          setTab((t) => t ?? (r.canManage && r.plugins.length === 0 ? 'browse' : 'yours'));
          setError(null);
        },
        (e: unknown) => setError(errorText(e)),
      ),
    [team],
  );
  useEffect(() => void load(), [load]);
  // Back from signing in, in another tab or the browser: look again.
  useEffect(() => {
    const again = () => void load();
    window.addEventListener('focus', again);
    return () => window.removeEventListener('focus', again);
  }, [load]);

  const act = async (key: string, work: () => Promise<unknown>) => {
    setBusy(key);
    setError(null);
    try {
      await work();
      await load();
      return true;
    } catch (e) {
      setError(errorText(e));
      await load().catch(() => {});
      return false;
    } finally {
      setBusy(null);
    }
  };

  const signIn = (p: PluginInfo) => {
    // The desktop app: the system browser, back to a listener on this computer.
    if (team.signInWithBrowser && p.builtin) {
      setNotice(null);
      void act(p.id, async () => {
        const done = await team.signInWithBrowser!(p.id);
        setNotice(`Connected ${done.app}${done.account ? ` as ${done.account}` : ''}.`);
      });
      return;
    }
    if (!p.signInUrl) return;
    setWaiting({ id: p.id, accounts: p.accounts?.length ?? 0 });
    openSignIn(p.signInUrl);
  };

  const revokeWords = (name: string, revoked: RevokeOutcome | undefined) =>
    revoked === 'revoked'
      ? `Disconnected ${name} and revoked its access.`
      : revoked === 'unsupported'
        ? `Disconnected ${name}. It has no way to revoke access from here: remove Workspace in ${name}’s own settings too.`
        : revoked === 'failed'
          ? `Disconnected ${name}, but it didn’t confirm revoking access: check ${name}’s own settings.`
          : `Disconnected ${name}.`;
  const disconnect = (p: PluginInfo, work: () => Promise<{ revoked?: RevokeOutcome }>) =>
    void act(p.id, async () => {
      const r = await work();
      setNotice(revokeWords(p.name, r.revoked));
    });

  // Turned on: off to Your apps, where it rises in, to connect.
  const turnOn = (body: Parameters<TeamApi['createPlugin']>[0]) =>
    act('add', async () => {
      await team.createPlugin(body);
      setAdding(null);
      setTab('yours');
    });

  const on = new Set((plugins ?? []).map((p) => p.catalogKey));
  // Another Workspace can be on more than once; the others once.
  const more = INTEGRATION_CATALOG.filter((a) => !a.url || !on.has(a.key));
  // The directory by family (Google Workspace, Microsoft 365, the rest), narrowed by name.
  const words = find.trim().toLowerCase();
  const shownApps = more.filter(
    (a) =>
      (category === 'all' || categoryOf(a.key) === category) &&
      (!words ||
        `${a.name} ${a.description} ${a.suite ? SUITE_NAMES[a.suite] : ''}`
          .toLowerCase()
          .includes(words)),
  );
  const families: [string, CatalogApp[]][] = [
    ...(Object.keys(SUITE_NAMES) as IntegrationSuite[]).map((suite): [string, CatalogApp[]] => [
      SUITE_NAMES[suite],
      shownApps.filter((a) => a.suite === suite),
    ]),
    ['More apps', shownApps.filter((a) => !a.suite)] as [string, CatalogApp[]],
  ].filter(([, apps]) => apps.length > 0);

  const browsing = canManage && tab === 'browse';
  const panel = canManage
    ? {
        id: 'integrations-tabs-panel',
        role: 'tabpanel',
        'aria-labelledby': `integrations-tabs-${tab ?? 'yours'}`,
      }
    : {};

  return (
    <div className="flex flex-col gap-4 p-4" data-testid="integrations">
      <p className="text-sm text-muted">
        Connect the apps you use. Each person connects their own account; owners and admins choose
        which apps are on. Connected apps work in buttons and automations, as the person who
        connected them.
      </p>
      {plugins === null && !error && <LoadingCards />}
      {canManage && plugins && tab && (
        <SegmentedTabs<'browse' | 'yours'>
          id="integrations-tabs"
          label="Apps"
          value={tab}
          onChange={setTab}
          className="self-start bg-hover"
          tabs={[
            { value: 'browse', label: 'Browse' },
            { value: 'yours', label: 'Your apps', count: plugins.length },
          ]}
        />
      )}

      {plugins && !browsing && (
        <div {...panel} className="ws-fade flex flex-col gap-2">
          {plugins.length === 0 && (
            <p className="text-sm text-faint">
              {canManage
                ? 'No apps are on yet. Turn one on in Browse.'
                : 'No apps are on yet. Owners and admins turn them on.'}
            </p>
          )}
          <ul className="ws-stagger flex flex-col gap-2">
            {plugins.map((p, i) => (
              <AppItem
                key={p.id}
                index={i}
                plugin={p}
                canManage={canManage}
                redirectUrl={p.mail ? mailRedirectUrl : redirectUrl}
                busy={busy === p.id}
                waiting={
                  waiting?.id === p.id &&
                  (p.mail ? (p.accounts?.length ?? 0) <= waiting.accounts : !p.connected)
                }
                team={team}
                desktopSignIn={!!team.signInWithBrowser}
                onSignIn={() => signIn(p)}
                onDisconnectAccount={(accountId) =>
                  disconnect(p, () => team.disconnectMailAccount(accountId))
                }
                onToken={(token) => act(p.id, () => team.connectPlugin(p.id, token))}
                onRefresh={() => void act(p.id, () => team.connectPlugin(p.id))}
                onDisconnect={() => disconnect(p, () => team.disconnectPlugin(p.id))}
                onChange={(changes) => {
                  // Shown at once; the list is read again once it's saved.
                  setPlugins(
                    (list) =>
                      list?.map((x) =>
                        x.id === p.id
                          ? {
                              ...x,
                              ...(changes.usableBy && { usableBy: changes.usableBy }),
                              ...(changes.disabledTools && {
                                disabledTools: changes.disabledTools,
                              }),
                            }
                          : x,
                      ) ?? null,
                  );
                  return act(p.id, () => team.updatePlugin(p.id, changes));
                }}
                onRemove={() => void act(p.id, () => team.deletePlugin(p.id))}
              />
            ))}
          </ul>
          {!canManage && (
            <p className="text-xs text-faint">
              Want another app? Owners and admins turn more on here (Google Workspace, Microsoft
              365, GitHub, Slack, Linear, Notion, Jira, and more, or any app with an MCP server).
            </p>
          )}
        </div>
      )}

      {plugins && browsing && (
        <div {...panel} className="ws-fade flex flex-col gap-4" data-testid="integration-directory">
          {plugins.length === 0 && (
            <p className="text-sm text-faint">
              No apps are on yet. Turn one on here; each person then connects their own account.
            </p>
          )}
          <div className="flex flex-wrap items-center gap-2">
            <label className="relative min-w-48 flex-1 sm:max-w-sm">
              <Search
                size={14}
                aria-hidden
                className="pointer-events-none absolute top-1/2 left-2.5 -translate-y-1/2 text-faint"
              />
              <input
                type="search"
                aria-label="Search apps"
                placeholder="Search apps"
                value={find}
                onChange={(e) => setFind(e.target.value)}
                className="h-8 w-full rounded-md bg-hover pr-2 pl-8 text-sm text-fg outline-none placeholder:text-faint focus:bg-surface focus:ring-2 focus:ring-accent/40"
              />
            </label>
            <select
              aria-label="Category"
              value={category}
              onChange={(e) => setCategory(e.target.value as Category | 'all')}
              className="h-8 rounded-md bg-hover px-2 text-sm text-fg outline-none focus:ring-2 focus:ring-accent/40"
            >
              <option value="all">All categories</option>
              {CATEGORIES.map((c) => (
                <option key={c} value={c}>
                  {c}
                </option>
              ))}
            </select>
            {more.some(builtinFor) && (
              <span className="ml-auto inline-flex items-center gap-1 text-xs text-faint">
                <BadgeCheck size={13} className="text-accent" aria-hidden /> One-click sign-in,
                nothing to set up
              </span>
            )}
          </div>
          {families.map(([family, apps]) => (
            <section key={family} className="flex flex-col gap-1.5" data-testid="directory-family">
              <h5 className="px-1 text-xs font-semibold text-muted">{family}</h5>
              <ul className="ws-stagger grid grid-cols-1 gap-1 sm:grid-cols-2">
                {apps.map((a, i) => {
                  const needsSignIn = a.signIn === 'builtin' && !builtinFor(a);
                  return (
                    <li
                      key={a.key}
                      style={{ ['--i' as string]: i }}
                      className="group flex items-center gap-3 rounded-lg p-2.5 transition-colors duration-150 hover:bg-card-hover"
                      data-testid="directory-app"
                    >
                      <IntegrationTile app={a} name={a.name} size={40} className="ws-lift" />
                      <div className="min-w-0 flex-1">
                        <div className="flex min-w-0 items-center gap-1.5">
                          <span className="truncate text-sm font-semibold">{a.name}</span>
                          {builtinFor(a) && (
                            <BadgeCheck
                              size={13}
                              className="shrink-0 text-accent"
                              role="img"
                              aria-label="One-click sign-in"
                              data-testid="one-click-sign-in"
                            >
                              <title>One-click sign-in: nothing to set up</title>
                            </BadgeCheck>
                          )}
                        </div>
                        <p className="line-clamp-2 text-xs leading-snug text-muted">
                          {needsSignIn
                            ? `Needs this server’s ${a.builtin?.provider === 'microsoft' ? 'Microsoft' : 'built-in'} sign-in`
                            : a.description}
                        </p>
                      </div>
                      <Button
                        variant="outline"
                        aria-label={`Turn on ${a.name}`}
                        disabled={busy === 'add' || needsSignIn}
                        onClick={() => {
                          // One click when there's nothing to ask; else a short form.
                          if (a.url && (a.signIn !== 'oauth-client' || builtinFor(a)))
                            void turnOn({ catalogKey: a.key });
                          else setAdding(a);
                        }}
                      >
                        Turn on
                      </Button>
                    </li>
                  );
                })}
              </ul>
            </section>
          ))}
          {families.length === 0 && (
            <p className="text-xs text-faint">
              No app by that name. Add any app by its MCP address.
            </p>
          )}
          {adding === null && (
            <Button className="self-start" onClick={() => setAdding('custom')}>
              <Plus size={14} /> Add an app by its MCP address
            </Button>
          )}
          {adding && (
            <div className="ws-rise">
              <TurnOn
                app={adding === 'custom' ? null : adding}
                redirectUrl={adding !== 'custom' && adding.mail ? mailRedirectUrl : redirectUrl}
                builtin={adding !== 'custom' && builtinFor(adding)}
                busy={busy === 'add'}
                onCancel={() => setAdding(null)}
                onTurnOn={(body) => void turnOn(body)}
              />
            </div>
          )}
        </div>
      )}
      {notice && !error && (
        <p role="status" className="ws-rise text-sm text-muted" data-testid="integrations-notice">
          {notice}
        </p>
      )}
      {error && (
        <p role="alert" className="ws-rise text-sm text-danger">
          {error}
        </p>
      )}
    </div>
  );
}

type Changes = Parameters<TeamApi['updatePlugin']>[1];

function AppItem({
  index = 0,
  plugin: p,
  canManage,
  redirectUrl,
  busy,
  waiting,
  team,
  desktopSignIn,
  onSignIn,
  onDisconnectAccount,
  onToken,
  onRefresh,
  onDisconnect,
  onChange,
  onRemove,
}: {
  /** Its place in the list (they rise in one after another). */
  index?: number;
  plugin: PluginInfo;
  canManage: boolean;
  redirectUrl: string;
  busy: boolean;
  waiting: boolean;
  team: TeamApi;
  /** The desktop app signs in through the system browser (any server). */
  desktopSignIn: boolean;
  onSignIn(): void;
  /** A mail app: disconnect one of one's accounts. */
  onDisconnectAccount(accountId: string): void;
  onToken(token: string): Promise<boolean>;
  onRefresh(): void;
  onDisconnect(): void;
  onChange(changes: Changes): Promise<boolean>;
  onRemove(): void;
}) {
  const app = catalogApp(p.catalogKey);
  const [open, setOpen] = useState(false);
  const [token, setToken] = useState<string | null>(null);
  const status = STATUS[p.status];
  const tools = p.tools.filter((t) => !p.disabledTools.includes(t.name)).length;
  const signsIn = p.auth !== 'none';
  // "Sign in with browser": the built-in sign-in (here, or from the desktop app).
  const browser = !!p.builtin && (desktopSignIn || (!p.needsLoopback && !!p.signInUrl));
  const browserLabel = p.builtinName ? `Sign in with ${p.builtinName}` : 'Sign in with browser';

  const accounts = p.accounts ?? [];

  let action: ReactNode = null;
  if (!p.canUse) {
    action = <span className="text-xs text-faint">Owners and admins only</span>;
  } else if (p.mail) {
    // Mail: as many accounts as one likes, each disconnected on its own (below).
    action = (
      <Button
        variant={p.connected ? undefined : 'primary'}
        onClick={onSignIn}
        disabled={busy || (!p.signInUrl && !browser)}
        aria-label={p.connected ? `Add another ${p.name} account` : `Connect ${p.name}`}
      >
        {p.connected ? <Plus size={14} /> : <Globe size={14} />}
        {p.connected ? 'Add account' : browser ? browserLabel : 'Connect'}
      </Button>
    );
  } else if (!signsIn) {
    action = (
      <Button onClick={onRefresh} disabled={busy} aria-label={`Refresh ${p.name}`}>
        <RefreshCw size={14} /> Refresh
      </Button>
    );
  } else if (p.connected) {
    action = (
      <Button onClick={onDisconnect} disabled={busy} aria-label={`Disconnect ${p.name}`}>
        <Unplug size={14} /> Disconnect & revoke
      </Button>
    );
  } else if (browser) {
    action = (
      <Button variant="primary" onClick={onSignIn} disabled={busy} aria-label={`Connect ${p.name}`}>
        <Globe size={14} /> {browserLabel}
      </Button>
    );
  } else if (p.auth === 'oauth' && !(p.builtin && p.needsLoopback)) {
    action = (
      <Button variant="primary" onClick={onSignIn} disabled={busy} aria-label={`Connect ${p.name}`}>
        <ExternalLink size={14} /> Connect
      </Button>
    );
  } else if (token === null && !p.builtin) {
    action = (
      <Button
        variant="primary"
        onClick={() => setToken('')}
        disabled={busy}
        aria-label={`Connect ${p.name}`}
      >
        Connect
      </Button>
    );
  }

  return (
    <li
      className="rounded-lg bg-card p-3 shadow-card"
      style={{ ['--i' as string]: index }}
      data-testid="integration"
    >
      <div className="flex items-center gap-3">
        <span className="relative shrink-0">
          <IntegrationTile app={app} name={p.name} size={40} />
          {p.canUse && p.connected && (
            <span
              aria-hidden
              data-testid="integration-connected-badge"
              className="ws-tick absolute -right-1 -bottom-1 flex size-4 items-center justify-center rounded-full bg-success text-white ring-2 ring-card"
            >
              <Check size={10} strokeWidth={3.5} />
            </span>
          )}
        </span>
        <div className="min-w-0 flex-1">
          <div className="flex min-w-0 items-center gap-2">
            <span className="truncate text-sm font-semibold">{p.name}</span>
            {p.canUse && (
              <span className={cn(pill, status.className)} data-testid="integration-status">
                {signsIn ? status.text : p.connected ? 'Ready' : status.text}
              </span>
            )}
          </div>
          <div className="truncate text-xs text-muted">
            {[
              p.mail
                ? `${accounts.length} account${accounts.length === 1 ? '' : 's'}`
                : // Not connected yet, it has no tools to count.
                  tools > 0 || p.connected
                  ? `${tools} tool${tools === 1 ? '' : 's'}`
                  : null,
              app?.description,
            ]
              .filter(Boolean)
              .join(' · ')}
            {p.lastUsedAt && ` · used ${formatDateTime(p.lastUsedAt)}`}
          </div>
          {p.connected && p.account?.email && (
            <div
              className="flex items-center gap-1 truncate text-xs text-muted"
              data-testid="integration-account"
            >
              Signed in as {p.account.email}
              {p.account.emailVerified && (
                <BadgeCheck size={12} className="text-success" aria-label="verified" />
              )}
            </div>
          )}
        </div>
        {action}
        {canManage && (
          <Button
            onClick={() => setOpen(!open)}
            aria-expanded={open}
            aria-label={`Settings for ${p.name}`}
          >
            <Settings2 size={14} />
          </Button>
        )}
      </div>
      {p.mail && p.canUse && accounts.length > 0 && (
        <ul className="mt-2 flex flex-col gap-1" aria-label={`Your ${p.name} accounts`}>
          {accounts.map((a) => (
            <li
              key={a.id}
              className="flex items-center gap-2 rounded bg-hover/40 px-2 py-1 text-sm"
              data-testid="mail-account"
            >
              <Mail size={14} className="shrink-0 text-muted" />
              <span className="min-w-0 flex-1 truncate">
                {a.email}
                {a.emailVerified && (
                  <BadgeCheck
                    size={12}
                    className="ml-1 inline align-[-2px] text-success"
                    aria-label="verified"
                  />
                )}
                {a.status !== 'connected' && (
                  <span className={`ml-2 text-xs ${STATUS[a.status].className}`}>
                    {STATUS[a.status].text}
                  </span>
                )}
              </span>
              {a.status === 'needs_auth' && (
                <Button
                  onClick={onSignIn}
                  disabled={busy}
                  aria-label={`Sign in to ${a.email} again`}
                >
                  Sign in again
                </Button>
              )}
              <Button
                onClick={() => onDisconnectAccount(a.id)}
                disabled={busy}
                aria-label={`Disconnect ${a.email}`}
              >
                <Unplug size={14} /> Disconnect & revoke
              </Button>
            </li>
          ))}
        </ul>
      )}
      {p.canUse && !p.connected && p.builtin && p.needsLoopback && !desktopSignIn && (
        <p className="mt-1 text-xs text-muted" data-testid="needs-desktop">
          Sign in to {p.name} from the Workspace desktop app (this server isn’t on your computer),
          or have an admin bring your own OAuth app (Advanced, in its settings).
        </p>
      )}
      {p.canUse &&
        !p.connected &&
        !p.mail &&
        p.auth === 'header' &&
        p.builtin &&
        token === null && (
          <details className="mt-1 text-xs">
            <summary className="cursor-pointer text-muted">Use a token instead (Advanced)</summary>
            <Button className="mt-1" onClick={() => setToken('')} disabled={busy}>
              Paste a token
            </Button>
          </details>
        )}
      {waiting && (
        <p className="mt-1 text-xs text-muted">
          Finish signing in in the tab that opened; this updates when you come back.
        </p>
      )}
      {p.lastError && !p.connected && !p.mail && p.canUse && (
        <p className="mt-1 text-xs text-danger">{p.lastError}</p>
      )}
      {token !== null && !p.connected && (
        <form
          className="mt-2 flex flex-col gap-1.5"
          onSubmit={(e) => {
            e.preventDefault();
            if (!token.trim()) return;
            void onToken(token.trim()).then((ok) => ok && setToken(null));
          }}
        >
          <div className="flex gap-2">
            <input
              aria-label={`Your ${p.name} token`}
              type="password"
              autoComplete="off"
              placeholder={app?.token ? 'Token' : `${p.headerName ?? 'Header'} value`}
              value={token}
              onChange={(e) => setToken(e.target.value)}
              className={`${field} flex-1`}
            />
            <Button type="submit" variant="primary" disabled={!token.trim() || busy}>
              Save
            </Button>
            <Button type="button" onClick={() => setToken(null)}>
              Cancel
            </Button>
          </div>
          <span className="text-xs text-muted">
            {app?.token?.help ?? `Sent in the ${p.headerName ?? ''} header.`} It’s yours only:
            others connect their own.
          </span>
        </form>
      )}
      {open && canManage && (
        <AppSettings
          plugin={p}
          app={app}
          team={team}
          redirectUrl={redirectUrl}
          busy={busy}
          onChange={onChange}
          onRemove={onRemove}
        />
      )}
    </li>
  );
}

function AppSettings({
  plugin: p,
  app,
  team,
  redirectUrl,
  busy,
  onChange,
  onRemove,
}: {
  plugin: PluginInfo;
  app: CatalogApp | null;
  team: TeamApi;
  redirectUrl: string;
  busy: boolean;
  onChange(changes: Changes): Promise<boolean>;
  onRemove(): void;
}) {
  const [url, setUrl] = useState(p.url ?? '');
  const [client, setClient] = useState<OauthClientInput>({
    clientId: p.oauthClient?.supplied ? p.oauthClient.clientId : '',
    clientSecret: '',
  });
  const supplied = p.oauthClient?.supplied === true;
  return (
    <div
      className="mt-2 flex flex-col gap-2 border-t border-line pt-2"
      data-testid="integration-settings"
    >
      <label className="flex items-center justify-between gap-2 text-sm">
        <span className="text-muted">Who may use it</span>
        <select
          aria-label={`Who may use ${p.name}`}
          value={p.usableBy}
          onChange={(e) => void onChange({ usableBy: e.target.value as 'admins' | 'members' })}
          className={field}
        >
          <option value="members">Everyone (members)</option>
          <option value="admins">Owners and admins</option>
        </select>
      </label>
      {/* A mail app's address is its mail API, a Microsoft 365 app's is Graph: nothing to change. */}
      {!p.mail && !app?.native && (
        <form
          className="flex items-center gap-2 text-sm"
          onSubmit={(e) => {
            e.preventDefault();
            if (url.trim() && url.trim() !== p.url) void onChange({ url: url.trim() });
          }}
        >
          <span className="shrink-0 text-muted">MCP address</span>
          <input
            aria-label={`MCP address of ${p.name}`}
            value={url}
            onChange={(e) => setUrl(e.target.value)}
            className={`${field} flex-1`}
          />
          {url.trim() !== (p.url ?? '') && (
            <Button type="submit" disabled={busy || !url.trim()}>
              Save
            </Button>
          )}
        </form>
      )}
      {(p.auth === 'oauth' || p.mail) && app?.signIn !== 'builtin' && (
        <details className="rounded-md bg-hover/40 p-2" open={supplied || undefined}>
          <summary className="cursor-pointer text-xs text-muted">
            Bring your own OAuth app (Advanced / self-hosted)
          </summary>
          <form
            className="mt-2 flex flex-col gap-1.5"
            onSubmit={(e) => {
              e.preventDefault();
              if (!client.clientId.trim()) return;
              void onChange({
                oauthClient: {
                  clientId: client.clientId.trim(),
                  ...(client.clientSecret && { clientSecret: client.clientSecret }),
                },
              });
            }}
          >
            <span className="text-xs text-muted">
              {supplied
                ? `Signs in as the client you registered (${p.oauthClient!.clientId}).`
                : p.builtin
                  ? `People sign in with Workspace’s own ${p.builtinName ?? ''} app; nothing to set up. To use an OAuth app you registered instead (self-hosted, or your organization’s), add it here with the redirect address below.`
                  : p.oauthClient
                    ? 'Workspace registered itself with the app. To use your own client instead, register it with the redirect address below.'
                    : (app?.clientHelp ??
                      'Workspace registers itself with the app when someone first connects. Apps that don’t allow that need a client you register, with the redirect address below.')}
            </span>
            <code className="select-all text-xs" data-testid="redirect-url">
              {redirectUrl}
            </code>
            <div className="flex flex-wrap gap-2">
              <input
                aria-label={`Client ID for ${p.name}`}
                placeholder="Client ID"
                value={client.clientId}
                onChange={(e) => setClient({ ...client, clientId: e.target.value })}
                className={`${field} flex-1`}
              />
              <input
                aria-label={`Client secret for ${p.name}`}
                placeholder={supplied ? 'Client secret (unchanged)' : 'Client secret'}
                type="password"
                autoComplete="off"
                value={client.clientSecret}
                onChange={(e) => setClient({ ...client, clientSecret: e.target.value })}
                className={`${field} flex-1`}
              />
              <Button type="submit" disabled={busy || !client.clientId.trim()}>
                Save client
              </Button>
              {supplied && (
                <Button
                  type="button"
                  disabled={busy}
                  onClick={() => void onChange({ oauthClient: null })}
                >
                  Remove client
                </Button>
              )}
            </div>
          </form>
        </details>
      )}
      <span className="text-xs text-muted">Tools</span>
      {p.tools.length === 0 && (
        <p className="text-xs text-faint">Listed once someone connects their account.</p>
      )}
      <ul className="flex flex-col gap-1">
        {p.tools.map((t) => {
          const enabled = !p.disabledTools.includes(t.name);
          return (
            <li
              key={t.name}
              className="flex items-start gap-2 text-sm"
              data-testid="integration-tool"
            >
              <input
                type="checkbox"
                className="mt-1"
                aria-label={`Allow ${t.name}`}
                checked={enabled}
                onChange={(e) =>
                  void onChange({
                    disabledTools: e.target.checked
                      ? p.disabledTools.filter((n) => n !== t.name)
                      : [...p.disabledTools, t.name],
                  })
                }
              />
              <div className="min-w-0">
                <span className="font-medium">{t.title ?? t.name}</span>
                {!t.readOnly && (
                  <span className="ml-1 text-xs text-muted">(can change things)</span>
                )}
                {t.description && (
                  <span className="block truncate text-xs text-faint">{t.description}</span>
                )}
              </div>
            </li>
          );
        })}
      </ul>
      {!p.mail && <DeveloperTools plugin={p} team={team} />}
      <div className="flex items-center justify-between gap-2">
        {app && (
          <a
            className="text-xs text-accent hover:underline"
            href={app.docs}
            target="_blank"
            rel="noreferrer noopener"
          >
            About {app.name}’s MCP server
          </a>
        )}
        <Button onClick={onRemove} disabled={busy} aria-label={`Remove ${p.name}`}>
          <Trash2 size={14} /> Turn off
        </Button>
      </div>
    </div>
  );
}

interface Draft {
  name: string;
  url: string;
  auth: 'none' | 'header' | 'oauth';
  headerName: string;
  clientId: string;
  clientSecret: string;
  usableBy: 'admins' | 'members';
}

/** Turning on an app that asks something first: its address, or its OAuth client; or any
 * app by its MCP address (`app` null). */
function TurnOn({
  app,
  redirectUrl,
  builtin,
  busy,
  onCancel,
  onTurnOn,
}: {
  app: CatalogApp | null;
  redirectUrl: string;
  /** The server has the built-in sign-in for it: a client of one's own is optional. */
  builtin?: boolean;
  busy: boolean;
  onCancel(): void;
  onTurnOn(body: Parameters<TeamApi['createPlugin']>[0]): void;
}) {
  const [d, setD] = useState<Draft>({
    name: '',
    url: app?.url ?? '',
    auth: 'oauth',
    headerName: 'Authorization',
    clientId: '',
    clientSecret: '',
    usableBy: 'members',
  });
  const set = (changes: Partial<Draft>) => setD({ ...d, ...changes });
  const needsClient = app?.signIn === 'oauth-client' && !builtin;
  const custom = app === null;
  const ready =
    d.url.trim() &&
    (!needsClient || d.clientId.trim()) &&
    (!custom || (d.name.trim() && (d.auth !== 'header' || d.headerName.trim())));
  const oauthClient: OauthClientInput | undefined = d.clientId.trim()
    ? { clientId: d.clientId.trim(), ...(d.clientSecret && { clientSecret: d.clientSecret }) }
    : undefined;
  return (
    <form
      className="flex flex-col gap-2 rounded-md border border-line p-3"
      data-testid="turn-on-app"
      onSubmit={(e) => {
        e.preventDefault();
        if (!ready) return;
        onTurnOn(
          custom
            ? {
                name: d.name.trim(),
                url: d.url.trim(),
                auth: d.auth,
                usableBy: d.usableBy,
                ...(d.auth === 'header' && { headerName: d.headerName.trim() }),
                ...(d.auth === 'oauth' && oauthClient && { oauthClient }),
              }
            : {
                catalogKey: app.key,
                url: d.url.trim(),
                usableBy: d.usableBy,
                ...(oauthClient && { oauthClient }),
              },
        );
      }}
    >
      <div className="flex items-center gap-2">
        {app && <IntegrationTile app={app} name={app.name} />}
        <span className="text-sm font-medium">{app ? app.name : 'An app by its MCP address'}</span>
      </div>
      {custom && (
        <input
          aria-label="App name"
          placeholder="Name"
          value={d.name}
          onChange={(e) => set({ name: e.target.value })}
          className={field}
        />
      )}
      {(custom || !app.url) && (
        <input
          aria-label="MCP server address"
          placeholder="https://…/mcp"
          value={d.url}
          onChange={(e) => set({ url: e.target.value })}
          className={field}
        />
      )}
      {custom && (
        <label className="flex items-center justify-between gap-2 text-sm">
          <span className="text-muted">People connect with</span>
          <select
            aria-label="People connect with"
            value={d.auth}
            onChange={(e) => set({ auth: e.target.value as Draft['auth'] })}
            className={field}
          >
            <option value="oauth">Its own sign-in (OAuth)</option>
            <option value="header">A token of their own</option>
            <option value="none">Nothing (an open server)</option>
          </select>
        </label>
      )}
      {custom && d.auth === 'header' && (
        <label className="flex items-center justify-between gap-2 text-sm">
          <span className="text-muted">The header it goes in</span>
          <input
            aria-label="Header name"
            value={d.headerName}
            onChange={(e) => set({ headerName: e.target.value })}
            className={`${field} w-40`}
          />
        </label>
      )}
      {builtin && (
        <p className="text-xs text-muted">
          People sign in with their browser; nothing to set up. Bring your own OAuth app under its
          settings later if you need to (self-hosted, or your organization’s).
        </p>
      )}
      {(needsClient || (custom && d.auth === 'oauth')) && (
        <div className="flex flex-col gap-1.5">
          <span className="text-xs text-muted">
            {app?.clientHelp ??
              'Optional: a client you registered with the app. Without one, Workspace registers itself when someone first connects.'}
          </span>
          <code className="select-all text-xs">{redirectUrl}</code>
          <div className="flex gap-2">
            <input
              aria-label="Client ID"
              placeholder="Client ID"
              value={d.clientId}
              onChange={(e) => set({ clientId: e.target.value })}
              className={`${field} flex-1`}
            />
            <input
              aria-label="Client secret"
              placeholder="Client secret"
              type="password"
              autoComplete="off"
              value={d.clientSecret}
              onChange={(e) => set({ clientSecret: e.target.value })}
              className={`${field} flex-1`}
            />
          </div>
        </div>
      )}
      <label className="flex items-center justify-between gap-2 text-sm">
        <span className="text-muted">Who may use it</span>
        <select
          aria-label="Who may use it"
          value={d.usableBy}
          onChange={(e) => set({ usableBy: e.target.value as Draft['usableBy'] })}
          className={field}
        >
          <option value="members">Everyone (members)</option>
          <option value="admins">Owners and admins</option>
        </select>
      </label>
      <div className="flex justify-end gap-2">
        <Button type="button" onClick={onCancel}>
          Cancel
        </Button>
        <Button type="submit" variant="primary" disabled={!ready || busy}>
          Turn on
        </Button>
      </div>
    </form>
  );
}
