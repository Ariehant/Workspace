/**
 * AI apps on this computer, as the person set them up in Workspace (Settings → AI apps on
 * this computer): each has its own id, a workspace, and what it may do there (Read only, or
 * Read and edit). The hub decides from this list, not from what a bridge says about itself:
 * an app's bridge only names its id (`--client`), and an id the person removed stops working.
 */
import { randomBytes, timingSafeEqual } from 'node:crypto';
import type { HubStore } from './store';

export type AgentAccess = 'read' | 'write';

export interface AgentClient {
  id: string;
  /** What the person called it ("Claude Desktop"). */
  name: string;
  workspaceId: string;
  access: AgentAccess;
  createdAt: number;
}

/** The hub setting with the list. */
export const AGENT_CLIENTS_SETTING = 'agents.clients';
/** The header a bridge names its app's id in. */
export const AGENT_HEADER = 'x-workspace-agent';
export const AGENT_ID = /^[A-Za-z0-9_-]{16,64}$/;
const WORKSPACE_ID = /^[A-Za-z0-9_-]{1,128}$/;

export const agentClients = (store: HubStore): AgentClient[] =>
  store.setting<AgentClient[]>(AGENT_CLIENTS_SETTING, []);

const save = (store: HubStore, clients: AgentClient[]) =>
  store.setSetting(AGENT_CLIENTS_SETTING, clients);

/** The app with this id (compared in constant time: ids work like keys). */
export function findAgentClient(store: HubStore, id: string | undefined): AgentClient | null {
  if (!id || !AGENT_ID.test(id)) return null;
  const given = Buffer.from(id);
  let found: AgentClient | null = null;
  for (const client of agentClients(store)) {
    const known = Buffer.from(client.id);
    if (known.length === given.length && timingSafeEqual(known, given)) found = client;
  }
  return found;
}

export class AgentInputError extends Error {}

function checkInput(input: { name?: unknown; access?: unknown }) {
  if (input.name !== undefined) {
    if (typeof input.name !== 'string' || !input.name.trim() || input.name.length > 100) {
      throw new AgentInputError('Give the app a name (up to 100 characters).');
    }
  }
  if (input.access !== undefined && input.access !== 'read' && input.access !== 'write') {
    throw new AgentInputError('Access is "read" or "write".');
  }
}

export function addAgentClient(
  store: HubStore,
  input: { name?: unknown; workspaceId?: unknown; access?: unknown },
): AgentClient {
  checkInput(input);
  if (typeof input.workspaceId !== 'string' || !WORKSPACE_ID.test(input.workspaceId)) {
    throw new AgentInputError('Name the workspace.');
  }
  if (!store.hasWorkspace(input.workspaceId)) {
    throw new AgentInputError(`No workspace ${input.workspaceId} on this computer.`);
  }
  const client: AgentClient = {
    id: randomBytes(24).toString('base64url'),
    name: (input.name as string).trim(),
    workspaceId: input.workspaceId,
    // Read only unless the person chose otherwise.
    access: input.access === 'write' ? 'write' : 'read',
    createdAt: Date.now(),
  };
  save(store, [...agentClients(store), client]);
  return client;
}

export function updateAgentClient(
  store: HubStore,
  id: string,
  input: { name?: unknown; access?: unknown },
): AgentClient | null {
  checkInput(input);
  const clients = agentClients(store);
  const client = clients.find((c) => c.id === id);
  if (!client) return null;
  if (typeof input.name === 'string') client.name = input.name.trim();
  if (input.access === 'read' || input.access === 'write') client.access = input.access;
  save(store, clients);
  return client;
}

export function removeAgentClient(store: HubStore, id: string): boolean {
  const clients = agentClients(store);
  const kept = clients.filter((c) => c.id !== id);
  if (kept.length === clients.length) return false;
  save(store, kept);
  return true;
}
