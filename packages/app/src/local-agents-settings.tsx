/**
 * Settings → AI apps on this computer (the desktop): Claude Desktop and Code, Cursor, Gemini
 * CLI, Codex and other MCP clients on this computer use this workspace through the local hub,
 * no server needed. They start Workspace's bridge (this app's binary as Node, with its
 * `mcp.js`) as a local MCP server. Off until turned on; Read only or Read and edit is chosen
 * per app, in the command it's given.
 */
import { Button } from '@workspace/ui';
import { Check, Copy, Loader2 } from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';
import type { LocalAgentsInfo, LocalAgentsPlatform } from './platform';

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

/** The config text for an app. */
export function agentConfig(app: AppId, info: LocalAgentsInfo, readOnly: boolean): string {
  const args = [info.script, '--workspace', info.workspaceId, ...(readOnly ? ['--read-only'] : [])];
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

export function LocalAgentsPanel({ agents }: { agents: LocalAgentsPlatform }) {
  const [info, setInfo] = useState<LocalAgentsInfo | null | undefined>(undefined);
  const [readOnly, setReadOnly] = useState(false);
  const [app, setApp] = useState<AppId>('claude-desktop');
  const [copied, setCopied] = useState(false);
  const [busy, setBusy] = useState(false);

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
  const text = agentConfig(app, info, readOnly);
  return (
    <div className="flex flex-col gap-4 p-4" data-testid="local-agents">
      <p className="text-sm text-muted">
        AI apps on this computer (Claude Desktop and Claude Code, Cursor, Gemini CLI, Codex and
        others that support MCP) can use this workspace directly, without a server. Their changes
        show here at once.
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
            Any program you run can then read your pages through them. Off: they can’t connect.
          </span>
        </span>
      </label>
      {info.enabled && (
        <>
          <fieldset className="flex flex-col gap-1 text-sm">
            <legend className="mb-1 text-xs font-medium text-muted">The app may</legend>
            <label className="flex items-center gap-2">
              <input type="radio" checked={!readOnly} onChange={() => setReadOnly(false)} />
              Read and edit
            </label>
            <label className="flex items-center gap-2">
              <input
                type="radio"
                checked={readOnly}
                onChange={() => setReadOnly(true)}
                data-testid="local-agents-read-only"
              />
              Read only
            </label>
          </fieldset>
          <div className="flex flex-col gap-2">
            <label className="flex flex-col gap-1 text-xs font-medium text-muted">
              App
              <select
                className="h-8 w-56 rounded-md border border-line bg-surface px-1.5 text-sm text-fg"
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
            <p className="text-xs text-faint">{chosen.where}</p>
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
          <p className="text-xs text-faint">
            Pages can contain text from other people, and an AI app may follow instructions it reads
            there: choose Read only when unsure.
          </p>
        </>
      )}
    </div>
  );
}
