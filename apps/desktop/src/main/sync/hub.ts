/**
 * The local hub (packages/hub): the small process the Workspace apps on this computer sync
 * through, on one port of 127.0.0.1. The first app that needs it starts it, with its own
 * binary as Node (`ELECTRON_RUN_AS_NODE`) and the bundled `hub.js`; it exits by itself once
 * no app has used it for a minute.
 *
 * `WORKSPACE_HUB=off` keeps the desktop off the hub: it then works alone, and syncs with a server
 * directly and live, as before.
 */
import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { defaultHubDir } from '@workspace/hub';
import { ensureHub, type HubLink } from '@workspace/hub/client';
import { ADDON_FILE } from '@workspace/native/node';
import { app } from 'electron';

export type { HubLink };

export const hubEnabled = () => process.env.WORKSPACE_HUB !== 'off';

/**
 * `WORKSPACE_SYNC_AUTO=1`: the hub syncs with the server as changes are made, instead of on
 * Sync now (the hub reads the same variable). The end-to-end tests of collaboration use it.
 */
export const syncAuto = () => process.env.WORKSPACE_SYNC_AUTO === '1';

const hubScript = () => fileURLToPath(new URL('./hub.js', import.meta.url));

/** Start a hub process, detached: it outlives this app while another app uses it. */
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
      // The secure core, for encrypted teamspaces (the hub loads it only once one shows up).
      ...(app.isPackaged &&
        !process.env.WORKSPACE_NATIVE_ADDON && {
          WORKSPACE_NATIVE_ADDON: join(process.resourcesPath, 'native', ADDON_FILE),
        }),
    },
  });
  child.on('error', (error) => console.warn('hub: could not start:', error.message));
  child.unref();
}

/** The running hub, or a new one (waits for it to listen). */
export function connectHub(): Promise<HubLink> {
  return ensureHub({ dir: defaultHubDir(), spawn: startHubProcess });
}
