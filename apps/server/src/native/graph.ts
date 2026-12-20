/**
 * Microsoft Graph, as the signed-in person: JSON reads and file downloads, nothing that
 * writes. The address is the configured one (`config.builtinOauth.endpoints.microsoft.api`),
 * so tests use a stand-in.
 */

export type Json = Record<string, unknown>;

/** Biggest file read for its text (Word, Excel, PowerPoint, plain text). */
export const MAX_FILE_BYTES = 10 * 1024 * 1024;

export class GraphError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
    this.name = 'GraphError';
  }
}

export interface Graph {
  /** Graph said the token is no good (a 401): sign in again. */
  readonly unauthorized: boolean;
  /** GET a path (`/me/drive/root/children`) with query parameters (`$top`…). */
  get<T = Json>(path: string, query?: Record<string, string>): Promise<T>;
  /** A file's bytes (following Graph's redirect to the download). */
  bytes(path: string): Promise<Uint8Array>;
}

export function graphClient(base: string, token: string, fetchFn: typeof fetch): Graph {
  const root = base.replace(/\/+$/, '');
  const url = (path: string, query?: Record<string, string>) => {
    const u = new URL(`${root}${path}`);
    for (const [k, v] of Object.entries(query ?? {})) u.searchParams.set(k, v);
    return u.toString();
  };
  const fail = async (res: Response): Promise<never> => {
    let message = `${res.status} ${res.statusText}`.trim();
    try {
      const body = (await res.json()) as { error?: { message?: string } };
      if (body.error?.message) message = `${res.status}: ${body.error.message}`;
    } catch {
      // Not JSON: the status says enough.
    }
    // A 401 says sign in again (the client notes it); others say what Graph said.
    throw new GraphError(res.status === 401 ? `401 Unauthorized: ${message}` : message, res.status);
  };
  const headers = { authorization: `Bearer ${token}`, accept: 'application/json' };
  let unauthorized = false;
  const failed = (res: Response) => {
    if (res.status === 401) unauthorized = true;
    return fail(res);
  };
  return {
    get unauthorized() {
      return unauthorized;
    },
    async get<T>(path: string, query?: Record<string, string>) {
      const res = await fetchFn(url(path, query), { headers });
      if (!res.ok) return failed(res);
      return (await res.json()) as T;
    },
    async bytes(path) {
      const res = await fetchFn(url(path), { headers: { authorization: headers.authorization } });
      if (!res.ok) return failed(res);
      const size = Number(res.headers.get('content-length') ?? 0);
      if (size > MAX_FILE_BYTES) throw new GraphError('That file is too big to read here', 413);
      const bytes = new Uint8Array(await res.arrayBuffer());
      if (bytes.byteLength > MAX_FILE_BYTES) {
        throw new GraphError('That file is too big to read here', 413);
      }
      return bytes;
    },
  };
}

/** A path segment, quoted for Graph's URLs. */
export const seg = (id: string) => encodeURIComponent(id);

/** A sharing link as Graph's share id (`u!` + base64url of the link). */
export const shareId = (link: string) => `u!${Buffer.from(link).toString('base64url')}`;
