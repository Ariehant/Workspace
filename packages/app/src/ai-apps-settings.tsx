/**
 * Settings → AI apps: ChatGPT, Claude, Gemini, Grok and other AI apps connect to Workspace
 * over MCP, at the server's `/mcp`. Each asks the person to sign in and allow it (one
 * workspace, read only or read and edit), and works as them, with their access. Here: the
 * address to give an app, one's connected apps (disconnect any), and for owners and admins,
 * whether the workspace lets AI apps connect at all.
 */
import { formatDateTime } from '@workspace/core';
import { Button } from '@workspace/ui';
import { Bot, Check, Copy, Loader2, Unplug } from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';
import type { AgentConnectionInfo, TeamApi } from './team';

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

export function AiAppsPanel({ team }: { team: TeamApi }) {
  const [mcpUrl, setMcpUrl] = useState<string | null>(null);
  const [connections, setConnections] = useState<AgentConnectionInfo[] | null>(null);
  const [workspace, setWorkspace] = useState<{ allowed: boolean; canChange: boolean } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);

  const load = useCallback(
    () =>
      Promise.all([team.mcpUrl(), team.agentConnections(), team.agentsAllowed()]).then(
        ([url, list, allowed]) => {
          setMcpUrl(url);
          setConnections(list.connections);
          setWorkspace(allowed);
          setError(null);
        },
        (e: unknown) => setError(errorText(e)),
      ),
    [team],
  );
  useEffect(() => void load(), [load]);

  const disconnect = async (id: string) => {
    setBusy(id);
    try {
      await team.disconnectAgent(id);
      await load();
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(null);
    }
  };

  const toggle = async (allowed: boolean) => {
    setBusy('switch');
    try {
      setWorkspace({ allowed: (await team.setAgentsAllowed(allowed)).allowed, canChange: true });
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(null);
    }
  };

  return (
    <div className="flex flex-col gap-4 p-4" data-testid="ai-apps">
      <p className="text-sm text-muted">
        Connect ChatGPT, Claude, Gemini, Grok and other AI apps that support MCP connectors. In the
        app, add a connector with this address: it opens Workspace to sign in, and you choose the
        workspace and whether it may only read or also edit. It works as you, with your access.
      </p>
      {mcpUrl && (
        <div className="flex items-center gap-2">
          <code
            className="min-w-0 flex-1 truncate rounded bg-hover px-2 py-1.5 text-xs"
            data-testid="ai-apps-url"
          >
            {mcpUrl}
          </code>
          <Button
            onClick={() => {
              void navigator.clipboard.writeText(mcpUrl);
              setCopied(true);
              setTimeout(() => setCopied(false), 2000);
            }}
          >
            {copied ? <Check size={14} /> : <Copy size={14} />}
            {copied ? 'Copied' : 'Copy'}
          </Button>
        </div>
      )}

      <section className="flex flex-col gap-2">
        <h3 className="text-sm font-medium">Your connected apps</h3>
        {connections === null && !error && (
          <Loader2 size={16} className="animate-spin text-muted" />
        )}
        {connections?.length === 0 && (
          <p className="text-sm text-faint">No AI app is connected to your account.</p>
        )}
        <ul className="flex flex-col gap-1">
          {connections?.map((c) => (
            <li
              key={c.id}
              className="flex items-center gap-2 rounded-md border border-line px-2 py-1.5"
              data-testid="ai-app"
            >
              <Bot size={15} className="shrink-0 text-muted" />
              <div className="min-w-0 flex-1">
                <div className="truncate text-sm font-medium">{c.app}</div>
                <div className="truncate text-xs text-faint">
                  {c.workspace.name} · {c.access === 'write' ? 'Read and edit' : 'Read only'} ·{' '}
                  {c.lastUsedAt ? `used ${formatDateTime(c.lastUsedAt)}` : 'not used yet'}
                </div>
              </div>
              <Button
                onClick={() => void disconnect(c.id)}
                disabled={busy === c.id}
                aria-label={`Disconnect ${c.app}`}
              >
                <Unplug size={14} />
                Disconnect
              </Button>
            </li>
          ))}
        </ul>
      </section>

      {workspace?.canChange && (
        <label className="flex items-start gap-2 text-sm">
          <input
            type="checkbox"
            className="mt-0.5"
            checked={workspace.allowed}
            disabled={busy === 'switch'}
            onChange={(e) => void toggle(e.target.checked)}
            data-testid="ai-apps-allowed"
          />
          <span>
            Let AI apps connect to this workspace
            <span className="block text-xs text-faint">
              Off: no one can connect one, and connected apps stop working here.
            </span>
          </span>
        </label>
      )}
      {workspace && !workspace.allowed && !workspace.canChange && (
        <p className="text-sm text-faint">This workspace’s owners turned off AI apps.</p>
      )}
      {error && (
        <p role="alert" className="text-sm text-danger">
          {error}
        </p>
      )}
    </div>
  );
}
