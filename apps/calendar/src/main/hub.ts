/**
 * The local hub (packages/hub), as the Workspace desktop starts it: the calendar starts one
 * too when it needs this computer's Workspace and none is running (its own binary as Node,
 * with the bundled `hub.js`). It leaves by itself once no app has used it for a minute.
 */
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dbPath, defaultHubDir } from '@workspace/hub/paths';
import { ensureHub, hubRequest, type HubLink } from '@workspace/hub/client';
import { app } from 'electron';

const hubScript = () => fileURLToPath(new URL('./hub.js', import.meta.url));

function startHubProcess(): void {
  const child = spawn(process.execPath, [hubScript()], {
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
    env: {
      ...process.env,
      ELECTRON_RUN_AS_NODE: '1',
      WORKSPACE_HUB_DIR: defaultHubDir(),
      WORKSPACE_HUB_VERSION: app.getVersion(),
    },
  });
  child.on('error', (error) => console.warn('hub: could not start:', error.message));
  child.unref();
}

/** The running hub, or a new one (waits for it to listen). */
export function connectHub(): Promise<HubLink> {
  return ensureHub({ dir: defaultHubDir(), spawn: startHubProcess });
}

/**
 * The workspaces the hub keeps (the Workspace desktop's on this computer). None, without
 * starting a hub, where no app ever used one (no Workspace desktop here).
 */
export async function hubWorkspaces(): Promise<{ id: string; name: string }[]> {
  if (!existsSync(dbPath(defaultHubDir()))) return [];
  const info = await hubRequest<{ workspaces: { id: string; name: string }[] }>(
    await connectHub(),
    'GET',
    '/hub/info',
  );
  return info.workspaces.map((w) => ({ id: w.id, name: w.name }));
}
