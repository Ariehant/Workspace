/**
 * The routes, without a web framework: each file registers its handlers on an `ApiRouter`.
 * The server hands them to Fastify; the local hub matches them itself (`RouteTable`).
 */
import type { ApiView } from './view';

export interface RouteTypes {
  Params?: Record<string, string>;
  Body?: unknown;
  Querystring?: Record<string, unknown>;
}

export interface ApiRequest<T extends RouteTypes = RouteTypes> {
  api: ApiView;
  params: T['Params'] extends object ? T['Params'] : Record<string, string>;
  query: T['Querystring'] extends object ? T['Querystring'] : Record<string, unknown>;
  body: T['Body'];
}

export type ApiHandler<T extends RouteTypes = RouteTypes> = (
  request: ApiRequest<T>,
) => Promise<unknown>;

export type ApiMethod = 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE';

export interface ApiRouter {
  get<T extends RouteTypes = RouteTypes>(path: string, handler: ApiHandler<T>): void;
  post<T extends RouteTypes = RouteTypes>(path: string, handler: ApiHandler<T>): void;
  patch<T extends RouteTypes = RouteTypes>(path: string, handler: ApiHandler<T>): void;
  put<T extends RouteTypes = RouteTypes>(path: string, handler: ApiHandler<T>): void;
  delete<T extends RouteTypes = RouteTypes>(path: string, handler: ApiHandler<T>): void;
}

/** The request's API view. */
export const viewOf = (request: { api: ApiView }): ApiView => request.api;

/** A router over any `add(method, path, handler)` (e.g. Fastify's `route`). */
export function routerOf(add: (method: ApiMethod, path: string, handler: ApiHandler) => void) {
  const on =
    (method: ApiMethod) =>
    <T extends RouteTypes>(path: string, handler: ApiHandler<T>) =>
      add(method, path, handler as unknown as ApiHandler);
  const router: ApiRouter = {
    get: on('GET'),
    post: on('POST'),
    patch: on('PATCH'),
    put: on('PUT'),
    delete: on('DELETE'),
  };
  return router;
}

interface Route {
  method: ApiMethod;
  parts: string[];
  handler: ApiHandler;
}

/** Routes kept in a list and matched by method and path (`/pages/:id`). */
export class RouteTable {
  private readonly routes: Route[] = [];
  readonly router = routerOf((method, path, handler) =>
    this.routes.push({ method, parts: path.split('/').filter(Boolean), handler }),
  );

  /** The handler for a path (without its query) and its params, or null. */
  match(
    method: string,
    path: string,
  ): { handler: ApiHandler; params: Record<string, string> } | null {
    const parts = path.split('/').filter(Boolean);
    for (const route of this.routes) {
      if (route.method !== method || route.parts.length !== parts.length) continue;
      const params: Record<string, string> = {};
      const ok = route.parts.every((part, i) => {
        if (part.startsWith(':')) {
          try {
            params[part.slice(1)] = decodeURIComponent(parts[i]!);
          } catch {
            return false;
          }
          return true;
        }
        return part === parts[i];
      });
      if (ok) return { handler: route.handler, params };
    }
    return null;
  }
}
