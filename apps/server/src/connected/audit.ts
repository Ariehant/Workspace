/**
 * Writing the activity log people see in Integrations (`store.connectedEvents`): never fails
 * the request it describes.
 */
import type { ConnectedAction, Plugin } from '@workspace/storage-remote';
import type { ServerContext } from '../context';

export async function audit(
  ctx: Pick<ServerContext, 'store'>,
  event: {
    plugin: Pick<Plugin, 'id' | 'workspaceId' | 'name'>;
    userId: string | null;
    account?: string | null;
    action: ConnectedAction;
    detail?: string | null;
  },
): Promise<void> {
  try {
    await ctx.store.connectedEvents.record({
      workspaceId: event.plugin.workspaceId,
      pluginId: event.plugin.id,
      app: event.plugin.name,
      userId: event.userId,
      account: event.account ?? null,
      action: event.action,
      detail: event.detail ?? null,
    });
  } catch {
    // The log is for people to look at; a failure to write it never stops the work.
  }
}

/** What disconnecting did at the app, in words for the activity log. */
export const REVOKE_WORDS = {
  revoked: 'Access revoked at the app',
  unsupported: 'The app has no way to revoke access from here; remove it in the app’s settings',
  failed: 'The app didn’t confirm revoking access',
  none: null,
} as const;
