/**
 * The `/v1` API's host on the server: docs from Postgres, edits through `ctx.docs.edit`
 * (past the access checks), people and bots from the store, signed file links.
 */
import { ApiEditRefused, type ApiHost } from '@workspace/api-core';
import type { ServerContext } from '../context';
import { EditRefused } from '../docs-edit';
import { FILE_SECRET, signedFileUrl } from '../files-routes';

export function serverApiHost(ctx: Pick<ServerContext, 'store' | 'docs' | 'config'>): ApiHost {
  const { store } = ctx;
  return {
    docState: (workspaceId, docId) => store.docState(workspaceId, docId),

    async edit(workspaceId, docId, userId, change, scope) {
      try {
        const { result } = await ctx.docs.edit(
          workspaceId,
          docId,
          userId === null ? { trusted: true, userId: null } : { userId },
          change,
          { scope },
        );
        return result;
      } catch (error) {
        if (error instanceof EditRefused) throw new ApiEditRefused(error.message);
        throw error;
      }
    },

    locateRow: async (workspaceId, rowId) =>
      (await store.search.locate(workspaceId, rowId))?.databaseId ?? null,

    async links(workspaceId) {
      const base = ctx.config.publicUrl;
      const secret = await store.automationSecrets.get(
        workspaceId,
        FILE_SECRET.databaseId,
        FILE_SECRET.automationId,
      );
      return {
        // Links that work for an hour without signing in (to the minute, so they repeat).
        fileUrl: (id) => {
          const expires = Math.ceil((Date.now() + 3600_000) / 60_000) * 60_000;
          return {
            url: signedFileUrl(base, secret, workspaceId, id, expires),
            expiry_time: new Date(expires).toISOString(),
          };
        },
        pageUrl: (id) => `${base}/w/${workspaceId}#page=${id}`,
      };
    },

    workspaceName: async (workspaceId) => (await store.getWorkspace(workspaceId))?.name ?? '',

    people: async (workspaceId) =>
      (await store.teams.members(workspaceId))
        .filter((m) => !m.disabled)
        .map((m) => ({ id: m.userId, name: m.name, avatar: m.avatar, email: m.email })),

    bots: (workspaceId) => store.integrations.list(workspaceId),

    async uploads(clientId, ids) {
      return (await store.fileUploads.many(clientId, ids)).flatMap((upload) =>
        upload.fileId
          ? [
              {
                id: upload.id,
                workspaceId: upload.workspaceId,
                file: { fileId: upload.fileId, name: upload.filename },
              },
            ]
          : [],
      );
    },
  };
}
