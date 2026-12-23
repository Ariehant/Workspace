/**
 * Attachments of a workspace: `HEAD`/`GET`/`PUT /api/workspaces/<id>/files/<file id>`.
 * File ids are content hashes (`<sha256>.<ext>`), so an upload is checked against its id
 * and uploading the same file twice is a no-op.
 */
import { contributes } from '@workspace/storage-remote';
import { createHash, createHmac, randomUUID, timingSafeEqual, type Hash } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Readable } from 'node:stream';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { atLeast } from './access/roles';
import { fail, requireUser, requireUserOrMedia } from './auth/context';
import type { ServerContext } from './context';
import { E2E_FILE_ID, STORED_FILE_ID, fileKey, type ByteRange } from './files';
import { hashOf } from './files/refs';
import { ACTIVE, decideMime } from './files/sniff';

const params = {
  type: 'object',
  properties: {
    id: { type: 'string', format: 'uuid' },
    fileId: { type: 'string', pattern: STORED_FILE_ID.source },
  },
} as const;

class TooLarge extends Error {}

/**
 * Signed links to files (Phase 6 M6): the API gives integrations links that work for an
 * hour without signing in, as Notion's do. Signed with a secret per workspace.
 */
export const FILE_SECRET = { databaseId: '*', automationId: 'files' } as const;

export const fileSignature = (
  secret: string,
  workspaceId: string,
  fileId: string,
  expires: number,
) => createHmac('sha256', secret).update(`${workspaceId}/${fileId}/${expires}`).digest('base64url');

export function signedFileUrl(
  base: string,
  secret: string,
  workspaceId: string,
  fileId: string,
  expires: number,
): string {
  const sig = fileSignature(secret, workspaceId, fileId, expires);
  return `${base}/api/files/signed/${workspaceId}/${fileId}?exp=${expires}&sig=${sig}`;
}

/** Bytes kept from the start of an upload, to tell what it is. */
const HEAD_BYTES = 512;

export function fileRoutes(app: FastifyInstance, ctx: ServerContext) {
  const signedIn = requireUser(ctx);
  // Downloads also take a phone app's media token (`?media=`), for `<img>` and links.
  const reader = requireUserOrMedia(ctx);
  const { store, files, config } = ctx;

  // Uploads arrive as raw bytes; the handler streams them (no buffering in memory).
  app.addContentTypeParser('application/octet-stream', (_request, payload, done) =>
    done(null, payload),
  );

  async function access(request: FastifyRequest<{ Params: { id: string } }>) {
    return store.roleOf(request.params.id, request.auth!.user.id);
  }

  /**
   * May `userId` download a file? Being in the workspace isn't enough: they must be able
   * to read a doc that shows it (as the indexer saw it), or have uploaded it themselves
   * (it's in a page they're still writing). A file just added to a page may not be
   * indexed yet, so on a miss the workspace is indexed first and asked again.
   */
  async function mayRead(workspaceId: string, userId: string, fileId: string) {
    const access = await ctx.access.workspace(workspaceId);
    const roles = access.roles(userId);
    // A sealed attachment: whoever may read its encrypted teamspace (no doc says which file
    // is where: the server can't read them).
    if (E2E_FILE_ID.test(fileId)) {
      const scopeId = await store.e2e.scopeOfFile(workspaceId, fileId);
      return scopeId !== null && atLeast(roles.get(scopeId), 'view');
    }
    if ((await store.fileUploader(workspaceId, fileId)) === userId) return true;
    const readable = async () =>
      (await store.docsWithFile(workspaceId, hashOf(fileId))).some((docId) =>
        access.canRead(roles, docId),
      );
    if (await readable()) return true;
    if ((await store.search.indexedSeq(workspaceId)) >= (await store.latestSeq(workspaceId))) {
      return false;
    }
    await ctx.indexer.run(workspaceId);
    return readable();
  }

  /** Stream a stored file (with ranges and caching), as the app or a signed link asks. */
  async function send(request: FastifyRequest, reply: FastifyReply, id: string, fileId: string) {
    const meta = await store.getFile(id, fileId);
    if (!meta) return fail(reply, 404, 'not_found', 'No such file.');
    const etag = `"${fileId}"`;
    const filename = encodeURIComponent(meta.name);
    reply
      .header('etag', etag)
      .header('accept-ranges', 'bytes')
      // Asked again each time (a 304 when unchanged): access is checked before that, so a
      // browser stops showing a file once its page is no longer shared with them.
      .header('cache-control', 'private, no-cache')
      .header('x-content-type-options', 'nosniff')
      // Served from our own origin: whatever it is, it can't run as our page.
      .header('content-security-policy', "sandbox; default-src 'none'")
      .header('x-file-name', filename)
      .header(
        'content-disposition',
        `${ACTIVE.test(meta.mime) ? 'attachment' : 'inline'}; filename*=UTF-8''${filename}`,
      );
    // Content-addressed: the same id is always the same bytes.
    if (request.headers['if-none-match']?.split(/\s*,\s*/).includes(etag)) {
      return reply.code(304).send();
    }
    const range = parseRange(request.headers.range, meta.size);
    if (range === 'unsatisfiable') {
      return reply.code(416).header('content-range', `bytes */${meta.size}`).send();
    }
    const stored = await files.get(fileKey(id, fileId), range ?? undefined);
    if (!stored) return fail(reply, 404, 'not_found', 'No such file.');
    reply.header('content-type', meta.mime);
    if (range) {
      return reply
        .code(206)
        .header('content-range', `bytes ${range.start}-${range.end}/${stored.size}`)
        .header('content-length', range.end - range.start + 1)
        .send(stored.body);
    }
    return reply.header('content-length', stored.size).send(stored.body);
  }

  app.get<{ Params: { id: string; fileId: string } }>(
    '/api/workspaces/:id/files/:fileId',
    { preHandler: reader, schema: { params } },
    async (request, reply) => {
      const { id, fileId } = request.params;
      // Not found either way: whether a file exists isn't told to who may not see it.
      if (!(await access(request)) || !(await mayRead(id, request.auth!.user.id, fileId))) {
        return fail(reply, 404, 'not_found', 'No such file.');
      }
      return send(request, reply, id, fileId);
    },
  );

  app.get<{
    Params: { id: string; fileId: string };
    Querystring: { exp?: string; sig?: string };
  }>('/api/files/signed/:id/:fileId', { schema: { params } }, async (request, reply) => {
    const { id, fileId } = request.params;
    const expires = Number(request.query.exp);
    const sig = Buffer.from(String(request.query.sig ?? ''));
    if (!Number.isInteger(expires) || expires < Date.now()) {
      return fail(reply, 403, 'expired', 'This link has expired.');
    }
    const secret = await store.automationSecrets.get(
      id,
      FILE_SECRET.databaseId,
      FILE_SECRET.automationId,
    );
    const expected = Buffer.from(fileSignature(secret, id, fileId, expires));
    if (sig.length !== expected.length || !timingSafeEqual(sig, expected)) {
      return fail(reply, 403, 'forbidden', 'This link is not valid.');
    }
    return send(request, reply, id, fileId);
  });

  app.put<{ Params: { id: string; fileId: string }; Body: Readable }>(
    '/api/workspaces/:id/files/:fileId',
    { preHandler: signedIn, schema: { params } },
    async (request, reply) => {
      const role = await access(request);
      if (!role) return fail(reply, 404, 'not_found', 'No such workspace.');
      const membership = await ctx.store.membership(request.params.id, request.auth!.user.id);
      if (!contributes(membership)) {
        return fail(reply, 403, 'forbidden', 'You can only read here.');
      }
      if (request.headers['content-type'] !== 'application/octet-stream') {
        return fail(reply, 415, 'invalid', 'Send the file as application/octet-stream.');
      }
      const { id, fileId } = request.params;
      const sealed = E2E_FILE_ID.test(fileId);
      // A sealed attachment names its encrypted teamspace, where they must be able to edit.
      let scopeId: string | null = null;
      if (sealed) {
        scopeId = String(request.headers['x-scope-id'] ?? '');
        const access = await ctx.access.workspace(id);
        const scope = access.scope(scopeId);
        if (
          !scope?.encrypted ||
          !atLeast(access.roles(request.auth!.user.id).get(scopeId), 'edit')
        ) {
          return fail(
            reply,
            403,
            'forbidden',
            'Sealed files go to an encrypted teamspace you can edit.',
          );
        }
        const known = await store.e2e.scopeOfFile(id, fileId);
        if (known !== null && known !== scopeId) {
          return fail(reply, 409, 'conflict', 'This file belongs to another teamspace.');
        }
      }
      const name = sealed
        ? 'Encrypted file'
        : decodeHeader(request.headers['x-file-name']) || 'Untitled';
      let mime = sealed
        ? 'application/octet-stream'
        : String(request.headers['x-file-mime'] || 'application/octet-stream').slice(0, 100);

      if ((await store.getFile(id, fileId)) && (await files.has(fileKey(id, fileId)))) {
        request.body.resume();
        return reply.code(200).send({ id: fileId, existed: true });
      }

      const tmp = join(tmpdir(), `workspace-upload-${randomUUID()}`);
      const hash = createHash('sha256');
      let size: number;
      try {
        const head: Buffer[] = [];
        size = await saveLimited(request.body, tmp, config.maxFileBytes, hash, head);
        // (A sealed file's id is a keyed hash of what's inside: it can't be checked here.)
        if (!sealed && !fileId.startsWith(hash.digest('hex'))) {
          return fail(reply, 400, 'hash_mismatch', "The file's content doesn't match its id.");
        }
        // Stored as what the content is, not what the client said it is.
        if (!sealed) mime = decideMime(mime, Buffer.concat(head));
        await files.putFile(fileKey(id, fileId), tmp, size, mime);
        await store.putFile(id, { id: fileId, name, mime, size }, request.auth!.user.id);
        if (scopeId) await store.e2e.addScopeFile(id, fileId, scopeId, request.auth!.user.id);
        return reply.code(201).send({ id: fileId, existed: false });
      } catch (error) {
        if (error instanceof TooLarge) {
          return tooLarge(reply, config.maxFileBytes);
        }
        throw error;
      } finally {
        await rm(tmp, { force: true });
      }
    },
  );

  app.get<{ Params: { id: string } }>(
    '/api/workspaces/:id/storage',
    {
      preHandler: signedIn,
      schema: {
        params: { type: 'object', properties: { id: { type: 'string', format: 'uuid' } } },
      },
    },
    async (request, reply) => {
      if (!(await access(request))) return fail(reply, 404, 'not_found', 'No such workspace.');
      return { bytes: await store.storageUsed(request.params.id) };
    },
  );
}

/**
 * Write a request body to `path`, hashing it, and stop (TooLarge) past `limit` bytes.
 * Returns the size.
 */
function saveLimited(
  body: Readable,
  path: string,
  limit: number,
  hash: Hash,
  head: Buffer[],
): Promise<number> {
  return new Promise((resolve, reject) => {
    const out = createWriteStream(path);
    let size = 0;
    let done = false;
    const finish = (error: Error | null) => {
      if (done) return;
      done = true;
      body.off('data', onData);
      if (error) {
        body.pause();
        out.destroy();
        reject(error);
      } else out.end(() => resolve(size));
    };
    const onData = (chunk: Buffer) => {
      if (size < HEAD_BYTES) head.push(chunk.subarray(0, HEAD_BYTES - size));
      size += chunk.length;
      if (size > limit) return finish(new TooLarge());
      hash.update(chunk);
      // Backpressure: wait for the disk before reading more.
      if (!out.write(chunk)) {
        body.pause();
        out.once('drain', () => body.resume());
      }
    };
    body.on('data', onData);
    body.once('end', () => finish(null));
    body.once('error', (error) => finish(error));
    out.once('error', (error) => finish(error));
  });
}

/**
 * One `bytes=` range (video seeking), clamped to the file. Null means the whole file
 * (no header, or one we don't support, like several ranges).
 */
export function parseRange(
  header: string | undefined,
  size: number,
): ByteRange | null | 'unsatisfiable' {
  const match = header ? /^bytes=(\d*)-(\d*)$/.exec(header.trim()) : null;
  if (!match || (!match[1] && !match[2])) return null;
  let start: number;
  let end: number;
  if (!match[1]) {
    // The last N bytes.
    const suffix = Number(match[2]);
    if (suffix === 0) return 'unsatisfiable';
    start = Math.max(0, size - suffix);
    end = size - 1;
  } else {
    start = Number(match[1]);
    end = match[2] ? Math.min(Number(match[2]), size - 1) : size - 1;
  }
  if (start >= size || start > end) return 'unsatisfiable';
  return { start, end };
}

function decodeHeader(value: string | string[] | undefined): string {
  if (typeof value !== 'string') return '';
  try {
    return decodeURIComponent(value).slice(0, 255);
  } catch {
    return '';
  }
}

function tooLarge(reply: FastifyReply, limit: number) {
  reply.header('connection', 'close');
  return fail(
    reply,
    413,
    'too_large',
    `Files can be at most ${Math.floor(limit / 1024 / 1024)} MB.`,
  );
}
