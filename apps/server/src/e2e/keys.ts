/**
 * Encrypted teamspaces' keys, on the server's side: it never holds one, but it keeps who
 * was handed which (envelopes), and says when a scope needs a new key.
 *
 * A scope needs a new key (rotation) when someone who held its current one may no longer
 * read it, or one of their devices was revoked: they may have kept the old key, so what's
 * written from now on is sealed under a key they never get. Their envelopes go at once;
 * the next full member's device online makes the new key (`POST …/rotate`).
 */
import type { E2eSignal } from '@workspace/core';
import { atLeast } from '../access/roles';
import type { WorkspaceAccess } from '../access/service';
import type { ServerContext } from '../context';

export class E2eKeys {
  constructor(private readonly ctx: ServerContext) {}

  /** Tell `userIds`' open connections in a workspace. */
  signal(workspaceId: string, userIds: Iterable<string>, signal: E2eSignal): void {
    const payload = JSON.stringify(signal);
    for (const userId of new Set(userIds)) this.ctx.realtime.signal?.(workspaceId, userId, payload);
  }

  /** The people who may read a scope (bots aside: they have no devices). */
  readersOf(access: WorkspaceAccess, scopeId: string): string[] {
    return access
      .memberIds()
      .filter((id) => !access.isBot(id) && atLeast(access.roles(id).get(scopeId), 'view'));
  }

  /** The people who make a scope's next key: those with full access to it. */
  rotatorsOf(access: WorkspaceAccess, scopeId: string): string[] {
    return access
      .memberIds()
      .filter((id) => !access.isBot(id) && atLeast(access.roles(id).get(scopeId), 'full'));
  }

  /**
   * After a workspace's access changed: anyone holding a scope's current key who may no
   * longer read it loses their envelopes, and the scope needs a new key.
   */
  async accessChanged(workspaceId: string): Promise<void> {
    const holders = await this.ctx.store.e2e.holdersIn(workspaceId);
    if (holders.length === 0) return;
    const access = await this.ctx.access.workspace(workspaceId);
    const lost = new Set<string>();
    for (const { scopeId, userId } of holders) {
      if (atLeast(access.roles(userId).get(scopeId), 'view')) continue;
      await this.ctx.store.e2e.dropEnvelopesOf(scopeId, userId);
      lost.add(scopeId);
    }
    await this.needRotation(workspaceId, [...lost]);
    // Someone may have been given a scope: its holders hand its key to their devices.
    await this.askHandout(workspaceId);
  }

  /**
   * Ask the holders of encrypted scopes' current keys to hand them to devices that need
   * them (`keys`): those of everyone who may read them, or of `userId` only (a new device).
   * Holders' devices online check who's waiting (`GET …/pending-devices`) and hand over.
   */
  async askHandout(workspaceId: string, userId?: string): Promise<void> {
    const holders = await this.ctx.store.e2e.holdersIn(workspaceId);
    if (holders.length === 0) return;
    const access = await this.ctx.access.workspace(workspaceId);
    const byScope = new Map<string, string[]>();
    for (const h of holders) byScope.set(h.scopeId, [...(byScope.get(h.scopeId) ?? []), h.userId]);
    for (const [scopeId, holding] of byScope) {
      if (userId && !atLeast(access.roles(userId).get(scopeId), 'view')) continue;
      this.signal(workspaceId, holding, { e2e: 'keys', scopeId });
    }
  }

  /** These scopes need a new key: mark them, and tell who can make it. */
  async needRotation(workspaceId: string, scopeIds: readonly string[]): Promise<void> {
    if (scopeIds.length === 0) return;
    const marked = await this.ctx.store.e2e.markRotation(scopeIds);
    if (marked.length === 0) return;
    // The model has needs_rotation (what a device is told when it asks for its keys).
    await this.ctx.access.changed(workspaceId);
    const access = await this.ctx.access.workspace(workspaceId);
    for (const scopeId of marked) {
      this.signal(workspaceId, this.rotatorsOf(access, scopeId), { e2e: 'rotate', scopeId });
    }
  }
}
