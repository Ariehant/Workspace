/**
 * Settings → Connect AI (the desktop): Claude Desktop and Code, Cursor, Gemini
 * CLI, Codex and other MCP clients on this computer use this workspace through the local hub,
 * no server needed. They start Workspace's bridge (this app's binary as Node, with its
 * `mcp.js`) as a local MCP server. Off until turned on. Each app is set up here and gets its
 * own id (`--client`): the hub looks it up and decides what it may do (Read only, or Read and
 * edit), so changing or removing it here takes effect whatever its config says.
 */
import { Button } from '@workspace/ui';
import { Check, Copy, Loader2, Trash2 } from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';
import type {
  LocalAgentAccess,
  LocalAgentClient,
  LocalAgentsInfo,
  LocalAgentsPlatform,
} from './platform';

type AppId = 'claude-desktop' | 'claude-code' | 'cursor' | 'gemini' | 'codex' | 'other';

const APPS: { id: AppId; label: string; where: string }[] = [
  {
    id: 'claude-desktop',
    label: 'Claude Desktop',
    where: 'Settings → Developer → Edit Config (claude_desktop_config.json), then restart Claude.',
  },
  { id: 'claude-code', label: 'Claude Code', where: 'Run this in a terminal.' },
  {
    id: 'cursor',
    label: 'Cursor',
    where: 'In ~/.cursor/mcp.json (or the project’s .cursor/mcp.json).',
  },
  { id: 'gemini', label: 'Gemini CLI', where: 'In ~/.gemini/settings.json.' },
  { id: 'codex', label: 'Codex', where: 'In ~/.codex/config.toml.' },
  {
    id: 'other',
    label: 'Another app',
    where: 'A local (stdio) MCP server: this command, with this environment.',
  },
];

const quote = (value: string) => (/^[\w./:@=-]+$/.test(value) ? value : JSON.stringify(value));

/** The config text for an app set up as `clientId`. */
export function agentConfig(app: AppId, info: LocalAgentsInfo, clientId: string): string {
  const args = [info.script, '--workspace', info.workspaceId, '--client', clientId];
  const server = { command: info.command, args, env: info.env };
  const envPairs = Object.entries(info.env);
  switch (app) {
    case 'claude-desktop':
    case 'cursor':
    case 'gemini':
      return JSON.stringify({ mcpServers: { workspace: server } }, null, 2);
    case 'claude-code':
      return [
        'claude mcp add workspace',
        ...envPairs.map(([k, v]) => `-e ${k}=${quote(v)}`),
        '--',
        quote(info.command),
        ...args.map(quote),
      ].join(' ');
    case 'codex':
      return [
        '[mcp_servers.workspace]',
        `command = ${JSON.stringify(info.command)}`,
        `args = [${args.map((a) => JSON.stringify(a)).join(', ')}]`,
        `env = { ${envPairs.map(([k, v]) => `${k} = ${JSON.stringify(v)}`).join(', ')} }`,
      ].join('\n');
    case 'other':
      return [
        ...envPairs.map(([k, v]) => `${k}=${quote(v)}`),
        quote(info.command),
        ...args.map(quote),
      ].join(' ');
  }
}

const selectClass = 'h-8 rounded-md border border-line bg-surface px-1.5 text-sm text-fg';

function AccessSelect({
  value,
  onChange,
  testId,
  disabled,
}: {
  value: LocalAgentAccess;
  onChange: (access: LocalAgentAccess) => void;
  testId?: string;
  disabled?: boolean;
}) {
  return (
    <select
      className={selectClass}
      value={value}
      disabled={disabled}
      aria-label="The app may"
      onChange={(e) => onChange(e.target.value as LocalAgentAccess)}
      data-testid={testId}
    >
      <option value="read">Read only</option>
      <option value="write">Read and edit</option>
    </select>
  );
}

export function LocalAgentsPanel({ agents }: { agents: LocalAgentsPlatform }) {
  const [info, setInfo] = useState<LocalAgentsInfo | null | undefined>(undefined);
  const [app, setApp] = useState<AppId>('claude-desktop');
  // Read only unless the person chooses otherwise.
  const [access, setAccess] = useState<LocalAgentAccess>('read');
  /** The app whose setup is shown. */
  const [shown, setShown] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(
    () =>
      agents.status().then(
        (found) => setInfo(found),
        () => setInfo(null),
      ),
    [agents],
  );
  useEffect(() => void load(), [load]);

  const toggle = async (enabled: boolean) => {
    if (!info) return;
    // Shown at once; the hub's answer follows (and puts it back if it failed).
    setInfo({ ...info, enabled });
    setBusy(true);
    try {
      setInfo(await agents.setEnabled(enabled));
    } catch {
      setInfo(info);
    } finally {
      setBusy(false);
    }
  };

  const change = async (run: () => Promise<LocalAgentsInfo | null>) => {
    setBusy(true);
    setError(null);
    try {
      const next = await run();
      if (!next) setError('The local hub didn’t answer. Try again in a moment.');
      else setInfo(next);
      return next;
    } catch {
      setError('The local hub didn’t answer. Try again in a moment.');
      return null;
    } finally {
      setBusy(false);
    }
  };

  const add = async () => {
    const before = new Set(info?.clients.map((c) => c.id));
    const label = APPS.find((a) => a.id === app)!.label;
    const next = await change(() => agents.change({ kind: 'add', name: label, access }));
    const made = next?.clients.find((c) => !before.has(c.id));
    if (made) setShown(made.id);
  };

  if (info === undefined) {
    return (
      <div className="p-4">
        <Loader2 size={16} className="animate-spin text-muted" />
      </div>
    );
  }
  if (info === null) {
    return (
      <p className="p-4 text-sm text-muted" data-testid="local-agents">
        AI apps on this computer go through Workspace’s local hub, which isn’t running. Open this
        again in a moment.
      </p>
    );
  }
  const chosen = APPS.find((a) => a.id === app)!;
  const current: LocalAgentClient | undefined = info.clients.find((c) => c.id === shown);
  const text = current ? agentConfig(app, info, current.id) : '';
  return (
    <div className="flex flex-col gap-4 p-4" data-testid="local-agents">
      <p className="text-sm text-muted">
        Connect the AI apps on this computer (Claude Desktop and Claude Code, Cursor, Gemini CLI,
        Codex and others that support MCP): they use this workspace directly, without a server.
        Their changes show here at once.
      </p>
      <label className="flex items-start gap-2 text-sm">
        <input
          type="checkbox"
          className="mt-0.5"
          checked={info.enabled}
          disabled={busy}
          onChange={(e) => void toggle(e.target.checked)}
          data-testid="local-agents-enabled"
        />
        <span>
          Let AI apps on this computer use Workspace
          <span className="block text-xs text-faint">
            Only the apps you set up below can connect, each with what you chose for it. Off: none
            can.
          </span>
        </span>
      </label>
      {info.enabled && (
        <>
          <div className="flex flex-wrap items-end gap-2">
            <label className="flex flex-col gap-1 text-xs font-medium text-muted">
              App
              <select
                className={`${selectClass} w-48`}
                value={app}
                onChange={(e) => setApp(e.target.value as AppId)}
                data-testid="local-agents-app"
              >
                {APPS.map((a) => (
                  <option key={a.id} value={a.id}>
                    {a.label}
                  </option>
                ))}
              </select>
            </label>
            <label className="flex flex-col gap-1 text-xs font-medium text-muted">
              It may
              <AccessSelect value={access} onChange={setAccess} testId="local-agents-access" />
            </label>
            <Button
              variant="primary"
              disabled={busy}
              onClick={() => void add()}
              data-testid="local-agents-add"
            >
              Set up
            </Button>
          </div>
          {info.clients.length > 0 && (
            <ul className="flex flex-col divide-y divide-line rounded-md border border-line">
              {info.clients.map((c) => (
                <li
                  key={c.id}
                  className="flex items-center gap-2 px-2 py-1.5 text-sm"
                  data-testid="local-agents-client"
                >
                  <span className="min-w-0 flex-1 truncate">{c.name}</span>
                  <AccessSelect
                    value={c.access}
                    disabled={busy}
                    onChange={(next) =>
                      void change(() => agents.change({ kind: 'access', id: c.id, access: next }))
                    }
                  />
                  <Button variant="ghost" onClick={() => setShown(shown === c.id ? null : c.id)}>
                    {shown === c.id ? 'Hide setup' : 'Setup'}
                  </Button>
                  <Button
                    variant="ghost"
                    aria-label={`Remove ${c.name}`}
                    disabled={busy}
                    onClick={() =>
                      void change(() => agents.change({ kind: 'remove', id: c.id })).then(() => {
                        if (shown === c.id) setShown(null);
                      })
                    }
                  >
                    <Trash2 size={14} />
                  </Button>
                </li>
              ))}
            </ul>
          )}
          {error && <p className="text-xs text-danger">{error}</p>}
          {current && (
            <div className="flex flex-col gap-2">
              <p className="text-xs text-faint">
                {current.name}: {chosen.where} Changing what it may do, or removing it here, takes
                effect at its next connection.
              </p>
              <pre
                className="max-h-56 overflow-auto rounded-md bg-hover p-2 text-xs whitespace-pre-wrap break-all"
                data-testid="local-agents-config"
              >
                {text}
              </pre>
              <div>
                <Button
                  onClick={() => {
                    void navigator.clipboard.writeText(text);
                    setCopied(true);
                    setTimeout(() => setCopied(false), 2000);
                  }}
                >
                  {copied ? <Check size={14} /> : <Copy size={14} />}
                  {copied ? 'Copied' : 'Copy'}
                </Button>
              </div>
            </div>
          )}
          <p className="text-xs text-faint">
            Pages can contain text from other people, and an AI app may follow instructions it reads
            there: choose Read only when unsure.
          </p>
        </>
      )}
    </div>
  );
}
