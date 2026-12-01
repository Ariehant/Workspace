/**
 * `GET /v1/users`, `GET /v1/users/:id` and `GET /v1/users/me` (the bot itself).
 * People need the "user information" capability; their emails, the "with emails" one.
 */
import {
  ApiError,
  botObject,
  listObject,
  notFound,
  parseId,
  parsePaging,
  personObject,
} from '@workspace/api-model';
import type { ApiRouter } from './router';
import { viewOf } from './router';
import type { ApiView } from './view';

async function everyone(api: ApiView) {
  const { host } = api;
  const workspaceName = await host.workspaceName(api.workspaceId);
  const withEmail = api.integration.capabilities.userInfo === 'email';
  const people = (await host.people(api.workspaceId)).map((m) => ({
    id: m.id,
    json: personObject(m, withEmail),
  }));
  const bots = (await host.bots(api.workspaceId)).map((b) => ({
    id: b.id,
    json: botObject(b, workspaceName),
  }));
  return [...people, ...bots];
}

function needUserInfo(api: ApiView) {
  if (api.integration.capabilities.userInfo === 'none') {
    throw new ApiError(
      'restricted_resource',
      'Insufficient permissions for this endpoint: the integration may not read user information.',
    );
  }
}

export function userRoutes(app: ApiRouter) {
  app.get('/users/me', async (request) => {
    const api = viewOf(request);
    return botObject(api.integration, await api.host.workspaceName(api.workspaceId));
  });

  app.get<{ Querystring: Record<string, unknown> }>('/users', async (request) => {
    const api = viewOf(request);
    needUserInfo(api);
    const list = await everyone(api);
    return listObject(
      list,
      (u) => u.id,
      parsePaging(request.query),
      'user',
      (u) => u.json,
    );
  });

  app.get<{ Params: { id: string } }>('/users/:id', async (request) => {
    const api = viewOf(request);
    const id = parseId(request.params.id);
    if (id === api.botId) {
      return botObject(api.integration, await api.host.workspaceName(api.workspaceId));
    }
    needUserInfo(api);
    const found = id ? (await everyone(api)).find((u) => u.id === id) : undefined;
    if (!found) throw notFound(request.params.id);
    return found.json;
  });
}
