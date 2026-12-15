/**
 * The stdio bridge: how AI apps on this computer (Claude Desktop and Claude Code, Cursor,
 * Gemini CLI, Codex, ...) reach Workspace. They start it as a local MCP server (stdin and
 * stdout); it passes each message to the local hub's `/w/<workspace>/mcp` and the answers
 * back. The hub may not be running (it leaves when unused): the bridge finds it, or starts
 * one, and finds the next one if it goes away.
 *
 * Nothing is printed to stdout but MCP messages (stderr gets the rest).
 */
import { spawn } from 'node:child_process';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import type { JSONRPCMessage } from '@modelcontextprotocol/sdk/types.js';
import { AGENT_HEADER, AGENT_ID } from './agents';
import { ensureHub, type HubLink } from './client';

export interface BridgeOptions {
  /** The hub's folder (`defaultHubDir()`). */
  dir: string;
  workspaceId: string;
  /** The app's id, as set up in Workspace (it decides what the app may do). */
  clientId: string;
  /** Start a hub process (the app's binary as Node, with its `hub.js`). */
  spawnHub(): void;
  /** Where messages come from and go (stdio, unless a test gives its own). */
  transport?: Transport;
}

/** Start a hub process detached, as the apps do: the app's binary as Node, and `hub.js`. */
export function spawnHubProcess(hubScript: string, env: NodeJS.ProcessEnv = process.env): void {
  const child = spawn(process.execPath, [hubScript], {
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
    env: { ...env, ELECTRON_RUN_AS_NODE: '1' },
  });
  child.on('error', (error) => console.error('hub: could not start:', error.message));
  child.unref();
}

/** Parse the bridge's arguments: `--workspace <id> --client <id>`. */
export function bridgeArgs(argv: readonly string[]): { workspaceId: string; clientId: string } {
  const value = (flag: string) => {
    const i = argv.indexOf(flag);
    return i >= 0 ? (argv[i + 1] ?? '') : '';
  };
  const workspaceId = value('--workspace');
  const clientId = value('--client');
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(workspaceId) || !AGENT_ID.test(clientId)) {
    throw new Error(
      'Usage: mcp.js --workspace <id> --client <id> (copy it from Workspace: Settings → AI apps on this computer)',
    );
  }
  return { workspaceId, clientId };
}

/** Run the bridge until stdin closes. */
export async function runBridge(options: BridgeOptions): Promise<void> {
  const transport: Transport = options.transport ?? new StdioServerTransport();
  let link: HubLink | null = null;
  const hub = () => ensureHub({ dir: options.dir, spawn: options.spawnHub });

  const post = (to: HubLink, message: JSONRPCMessage) =>
    fetch(`${to.baseUrl}/w/${options.workspaceId}/mcp`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${to.token}`,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        [AGENT_HEADER]: options.clientId,
      },
      body: JSON.stringify(message),
      signal: AbortSignal.timeout(5 * 60_000),
    });

  /** An error answer for a request (notifications get none). */
  const refuse = async (message: JSONRPCMessage, text: string) => {
    if ('id' in message && message.id !== undefined && 'method' in message) {
      await transport.send({
        jsonrpc: '2.0',
        id: message.id,
        error: { code: -32001, message: text },
      });
    }
  };

  transport.onmessage = (message) => {
    void (async () => {
      let res: Response;
      try {
        link ??= await hub();
        try {
          res = await post(link, message);
          // Another hub took over (a new token): find it.
          if (res.status === 401) throw new Error('unauthorized');
        } catch {
          link = await hub();
          res = await post(link, message);
        }
      } catch (error) {
        return refuse(
          message,
          `Workspace isn’t reachable on this computer: ${(error as Error).message}`,
        );
      }
      if (res.status === 202) return;
      const text = await res.text();
      let answer: unknown;
      try {
        answer = JSON.parse(text);
      } catch {
        return refuse(message, `Workspace answered ${res.status}.`);
      }
      // The hub's own refusals (turned off, read only, ...): as an error the agent can show.
      if (!res.ok && answer && typeof answer === 'object' && !('jsonrpc' in answer)) {
        const detail = answer as { error_description?: string; error?: string };
        return refuse(message, detail.error_description ?? detail.error ?? `Error ${res.status}`);
      }
      for (const out of Array.isArray(answer) ? answer : [answer]) {
        await transport.send(out as JSONRPCMessage);
      }
    })().catch((error: unknown) => console.error('bridge:', error));
  };

  await new Promise<void>((resolve) => {
    transport.onclose = () => resolve();
    void transport.start();
  });
}
