/**
 * Settings → Plugins: Workspace and other apps, both ways, over MCP.
 *
 * - **Apps that connect to Workspace** (ChatGPT, Claude, Gemini…): the address to give them,
 *   one's connected apps, and the workspace's switch (`AiAppsPanel`).
 * - **Apps Workspace connects to** (GitHub, Slack, an AI app, another Workspace…): their MCP
 *   servers, whose tools buttons and automations call. Owners and admins add them (an
 *   address, and how it signs in), sign them in, choose who may use them and which tools are
 *   on; members see what they may use.
 */
import { formatDateTime } from '@workspace/core';
import { Button } from '@workspace/ui';
import { ExternalLink, Loader2, Plus, RefreshCw, Trash2 } from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';
import { AiAppsPanel } from './ai-apps-settings';
import type { PluginInfo, TeamApi } from './team';

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

const field =
  'h-8 min-w-0 rounded border border-line bg-transparent px-2 text-sm text-fg outline-none focus:border-accent';

const STATUS: Record<PluginInfo['status'], { text: string; className: string }> = {
  new: { text: 'Not signed in yet', className: 'text-muted' },
  connected: { text: 'Connected', className: 'text-success' },
  needs_auth: { text: 'Needs signing in', className: 'text-danger' },
  failing: { text: 'Can’t reach it', className: 'text-danger' },
};

export function PluginsPanel({ team }: { team: TeamApi }) {
  return (
    <div className="flex flex-col" data-testid="plugins-settings">
      <section className="border-b border-line">
        <h3 className="px-4 pt-4 text-sm font-semibold">Apps that connect to Workspace</h3>
        <AiAppsPanel team={team} />
      </section>
      <section>
        <h3 className="px-4 pt-4 text-sm font-semibold">Apps Workspace connects to</h3>
        <OutboundPlugins team={team} />
      </section>
    </div>
  );
}

interface Draft {
  name: string;
  url: string;
  auth: 'none' | 'header' | 'oauth';
  headerName: string;
  headerValue: string;
  usableBy: 'admins' | 'members';
}

const EMPTY: Draft = {
  name: '',
  url: '',
  auth: 'oauth',
  headerName: 'Authorization',
  headerValue: '',
  usableBy: 'admins',
};

/** Open the other app's sign-in (in this browser; the desktop app, the default browser). */
const openSignIn = (url: string) => window.open(url, '_blank', 'noopener');

function OutboundPlugins({ team }: { team: TeamApi }) {
  const [plugins, setPlugins] = useState<PluginInfo[] | null>(null);
  const [canManage, setCanManage] = useState(false);
  const [redirectUrl, setRedirectUrl] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [waiting, setWaiting] = useState<string | null>(null);

  const load = useCallback(
    () =>
      team.plugins().then(
        (r) => {
          setPlugins(r.plugins);
          setCanManage(r.canManage);
          setRedirectUrl(r.redirectUrl);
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
    try {
      await work();
      await load();
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(null);
    }
  };

  const add = (d: Draft) => {
    // Opened now, while it's a click (a tab opened after waiting would be blocked).
    const tab = d.auth === 'oauth' ? window.open('about:blank', '_blank') : null;
    return act('add', async () => {
      let made: PluginInfo;
      try {
        made = await team.createPlugin({
          name: d.name.trim(),
          url: d.url.trim(),
          auth: d.auth,
          usableBy: d.usableBy,
          ...(d.auth === 'header' && {
            headerName: d.headerName.trim(),
            headerValue: d.headerValue,
          }),
        });
      } catch (e) {
        tab?.close();
        throw e;
      }
      setDraft(null);
      if (made.signInUrl) {
        setWaiting(made.id);
        if (tab) {
          tab.opener = null;
          tab.location.href = made.signInUrl;
        } else openSignIn(made.signInUrl);
      } else tab?.close();
    });
  };

  const connect = (p: PluginInfo) =>
    act(p.id, async () => {
      if (p.auth === 'oauth' && p.signInUrl) {
        setWaiting(p.id);
        openSignIn(p.signInUrl);
      } else {
        await team.connectPlugin(p.id);
      }
    });

  return (
    <div className="flex flex-col gap-3 p-4" data-testid="plugins">
      <p className="text-sm text-muted">
        Connect GitHub, Slack, Drive, Jira, AI apps or any app with an MCP server. Its tools become
        a “Call a plugin” step in buttons and automations: they run on the server, as the person who
        pressed the button or made the automation.
      </p>
      {plugins === null && !error && <Loader2 size={16} className="animate-spin text-muted" />}
      {plugins?.length === 0 && (
        <p className="text-sm text-faint">
          {canManage
            ? 'No plugins yet. Add one with its MCP server’s address.'
            : 'No plugins yet. Owners and admins add them.'}
        </p>
      )}
      <ul className="flex flex-col gap-2">
        {plugins?.map((p) => (
          <PluginItem
            key={p.id}
            plugin={p}
            canManage={canManage}
            busy={busy === p.id}
            waiting={waiting === p.id && p.status !== 'connected'}
            onConnect={() => void connect(p)}
            onChange={(changes) => {
              // Shown at once; the list is read again once it's saved.
              setPlugins(
                (list) => list?.map((x) => (x.id === p.id ? { ...x, ...changes } : x)) ?? null,
              );
              void act(p.id, () => team.updatePlugin(p.id, changes));
            }}
            onRemove={() => void act(p.id, () => team.deletePlugin(p.id))}
          />
        ))}
      </ul>

      {canManage && !draft && (
        <Button className="self-start" onClick={() => setDraft(EMPTY)}>
          <Plus size={14} /> Add a plugin
        </Button>
      )}
      {canManage && draft && (
        <AddPlugin
          draft={draft}
          redirectUrl={redirectUrl}
          busy={busy === 'add'}
          onChange={setDraft}
          onCancel={() => setDraft(null)}
          onAdd={() => void add(draft)}
        />
      )}
      {error && (
        <p role="alert" className="text-sm text-danger">
          {error}
        </p>
      )}
    </div>
  );
}

function PluginItem({
  plugin: p,
  canManage,
  busy,
  waiting,
  onConnect,
  onChange,
  onRemove,
}: {
  plugin: PluginInfo;
  canManage: boolean;
  busy: boolean;
  waiting: boolean;
  onConnect(): void;
  onChange(changes: { usableBy?: 'admins' | 'members'; disabledTools?: string[] }): void;
  onRemove(): void;
}) {
  const [open, setOpen] = useState(false);
  const status = STATUS[p.status];
  const on = p.tools.filter((t) => !p.disabledTools.includes(t.name)).length;
  return (
    <li className="rounded-md border border-line px-3 py-2" data-testid="plugin">
      <div className="flex items-center gap-2">
        <div className="min-w-0 flex-1">
          <div className="truncate text-sm font-medium">{p.name}</div>
          <div className="truncate text-xs text-faint">
            <span className={status.className} data-testid="plugin-status">
              {status.text}
            </span>
            {' · '}
            {on} tool{on === 1 ? '' : 's'}
            {p.url && ` · ${p.url}`}
            {p.lastUsedAt && ` · used ${formatDateTime(p.lastUsedAt)}`}
          </div>
        </div>
        <Button onClick={() => setOpen(!open)} aria-expanded={open}>
          {open ? 'Close' : 'Tools'}
        </Button>
        {canManage && (
          <>
            <Button onClick={onConnect} disabled={busy} aria-label={`Connect ${p.name}`}>
              {p.auth === 'oauth' ? <ExternalLink size={14} /> : <RefreshCw size={14} />}
              {p.auth === 'oauth' && p.status !== 'connected' ? 'Sign in' : 'Refresh'}
            </Button>
            <Button onClick={onRemove} disabled={busy} aria-label={`Remove ${p.name}`}>
              <Trash2 size={14} />
            </Button>
          </>
        )}
      </div>
      {waiting && (
        <p className="mt-1 text-xs text-muted">
          Finish signing in in the tab that opened; this updates when you come back.
        </p>
      )}
      {p.lastError && p.status !== 'connected' && (
        <p className="mt-1 text-xs text-danger">{p.lastError}</p>
      )}
      {!canManage && (
        <p className="mt-1 text-xs text-faint">
          {p.canUse
            ? 'You can use it in buttons and automations.'
            : 'Only owners and admins use it.'}
        </p>
      )}
      {open && (
        <div className="mt-2 flex flex-col gap-2 border-t border-line pt-2">
          {canManage && (
            <label className="flex items-center justify-between gap-2 text-sm">
              <span className="text-muted">Who may use it</span>
              <select
                aria-label={`Who may use ${p.name}`}
                value={p.usableBy}
                onChange={(e) => onChange({ usableBy: e.target.value as 'admins' | 'members' })}
                className={field}
              >
                <option value="admins">Owners and admins</option>
                <option value="members">Members too</option>
              </select>
            </label>
          )}
          {p.tools.length === 0 && <p className="text-xs text-faint">No tools listed yet.</p>}
          <ul className="flex flex-col gap-1">
            {p.tools.map((t) => {
              const enabled = !p.disabledTools.includes(t.name);
              return (
                <li
                  key={t.name}
                  className="flex items-start gap-2 text-sm"
                  data-testid="plugin-tool"
                >
                  {canManage && (
                    <input
                      type="checkbox"
                      className="mt-1"
                      aria-label={`Allow ${t.name}`}
                      checked={enabled}
                      onChange={(e) =>
                        onChange({
                          disabledTools: e.target.checked
                            ? p.disabledTools.filter((n) => n !== t.name)
                            : [...p.disabledTools, t.name],
                        })
                      }
                    />
                  )}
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
        </div>
      )}
    </li>
  );
}

function AddPlugin({
  draft,
  redirectUrl,
  busy,
  onChange,
  onCancel,
  onAdd,
}: {
  draft: Draft;
  redirectUrl: string;
  busy: boolean;
  onChange(draft: Draft): void;
  onCancel(): void;
  onAdd(): void;
}) {
  const set = (changes: Partial<Draft>) => onChange({ ...draft, ...changes });
  const ready =
    draft.name.trim() &&
    draft.url.trim() &&
    (draft.auth !== 'header' || (draft.headerName.trim() && draft.headerValue));
  return (
    <form
      className="flex flex-col gap-2 rounded-md border border-line p-3"
      data-testid="add-plugin"
      onSubmit={(e) => {
        e.preventDefault();
        if (ready) onAdd();
      }}
    >
      <input
        aria-label="Plugin name"
        placeholder="Name (GitHub, Slack…)"
        value={draft.name}
        onChange={(e) => set({ name: e.target.value })}
        className={field}
      />
      <input
        aria-label="MCP server address"
        placeholder="https://…/mcp"
        value={draft.url}
        onChange={(e) => set({ url: e.target.value })}
        className={field}
      />
      <label className="flex items-center justify-between gap-2 text-sm">
        <span className="text-muted">Sign in with</span>
        <select
          aria-label="Sign in with"
          value={draft.auth}
          onChange={(e) => set({ auth: e.target.value as Draft['auth'] })}
          className={field}
        >
          <option value="oauth">Its own sign-in (OAuth)</option>
          <option value="header">An API key or token</option>
          <option value="none">Nothing (an open server)</option>
        </select>
      </label>
      {draft.auth === 'header' && (
        <div className="flex gap-2">
          <input
            aria-label="Header name"
            value={draft.headerName}
            onChange={(e) => set({ headerName: e.target.value })}
            className={`${field} w-40`}
          />
          <input
            aria-label="Header value"
            type="password"
            placeholder="Bearer …"
            value={draft.headerValue}
            onChange={(e) => set({ headerValue: e.target.value })}
            className={`${field} flex-1`}
          />
        </div>
      )}
      {draft.auth === 'oauth' && redirectUrl && (
        <p className="text-xs text-muted">
          Signing in opens the app in a new tab. If it asks you to register Workspace first, its
          redirect address is <code className="select-all">{redirectUrl}</code>.
        </p>
      )}
      <label className="flex items-center justify-between gap-2 text-sm">
        <span className="text-muted">Who may use it</span>
        <select
          aria-label="Who may use it"
          value={draft.usableBy}
          onChange={(e) => set({ usableBy: e.target.value as Draft['usableBy'] })}
          className={field}
        >
          <option value="admins">Owners and admins</option>
          <option value="members">Members too</option>
        </select>
      </label>
      <div className="flex justify-end gap-2">
        <Button type="button" onClick={onCancel}>
          Cancel
        </Button>
        <Button type="submit" variant="primary" disabled={!ready || busy}>
          {draft.auth === 'oauth' ? 'Add and sign in' : 'Add'}
        </Button>
      </div>
    </form>
  );
}
