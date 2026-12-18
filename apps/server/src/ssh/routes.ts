/**
 * The SSH gateway's routes: a person's own keys (to connect with), and how teammates reach
 * the gateway (for invite codes).
 *
 * - `GET /api/ssh/info`: whether it's on, the address and port teammates use, and its host
 *   key fingerprint.
 * - `GET /api/ssh/keys`, `POST /api/ssh/keys` (`publicKey`, `label`), `DELETE /api/ssh/keys/:id`
 *   (closes the connections made with it).
 */
import type { FastifyInstance } from 'fastify';
import { MAX_SSH_KEYS, type SshKey } from '@workspace/storage-remote';
import { fail, requireUser } from '../auth/context';
import type { ServerContext } from '../context';
import { readPublicKey } from './gateway';

const view = (k: SshKey) => ({
  id: k.id,
  publicKey: k.publicKey,
  fingerprint: k.fingerprint,
  label: k.label,
  createdAt: k.createdAt,
  lastUsedAt: k.lastUsedAt,
});

export function sshRoutes(app: FastifyInstance, ctx: ServerContext) {
  const signedIn = requireUser(ctx);
  const { sshKeys } = ctx.store;

  app.get('/api/ssh/info', { preHandler: signedIn }, async () => {
    const ssh = ctx.config.ssh;
    if (!ssh || !ctx.ssh) return { enabled: false };
    return {
      enabled: true,
      host: ssh.publicHost,
      port: ssh.publicPort,
      fingerprint: ctx.ssh.fingerprint,
      // The VPS relay, if any (its keys stay on the server and in invite codes).
      relay:
        ssh.relay && ctx.ssh.relay
          ? {
              host: ssh.relay.host,
              port: ssh.relay.port,
              fingerprint: ssh.relay.fingerprint,
              ...ctx.ssh.relay.current,
            }
          : null,
    };
  });

  app.get('/api/ssh/keys', { preHandler: signedIn }, async (request) => ({
    keys: (await sshKeys.list(request.auth!.user.id)).map(view),
  }));

  app.post<{ Body: { publicKey: string; label?: string } }>(
    '/api/ssh/keys',
    {
      preHandler: signedIn,
      schema: {
        body: {
          type: 'object',
          required: ['publicKey'],
          properties: {
            publicKey: { type: 'string', minLength: 1, maxLength: 4096 },
            label: { type: 'string', maxLength: 100 },
          },
        },
      },
    },
    async (request, reply) => {
      const read = readPublicKey(request.body.publicKey);
      if (!read) {
        return fail(
          reply,
          400,
          'invalid',
          'That isn’t a public key Workspace takes (ed25519, ECDSA, or RSA of 2048 bits or more).',
        );
      }
      const key = await sshKeys.add({
        userId: request.auth!.user.id,
        ...read,
        label: request.body.label?.trim() ?? '',
      });
      if (!key) {
        return fail(
          reply,
          409,
          'conflict',
          `That key is already in use, or you have ${MAX_SSH_KEYS} keys already.`,
        );
      }
      return reply.code(201).send({ key: view(key) });
    },
  );

  app.delete<{ Params: { id: string } }>(
    '/api/ssh/keys/:id',
    {
      preHandler: signedIn,
      schema: {
        params: { type: 'object', properties: { id: { type: 'string', format: 'uuid' } } },
      },
    },
    async (request, reply) => {
      if (!(await sshKeys.remove(request.auth!.user.id, request.params.id))) {
        return fail(reply, 404, 'not_found', 'No such key.');
      }
      ctx.ssh?.closeKey(request.params.id);
      return { ok: true };
    },
  );
}
