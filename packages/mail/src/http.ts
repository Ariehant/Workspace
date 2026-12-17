import { MailError, type MailApiOptions } from './types';

/** JSON requests to one API with a bearer token; errors become MailError with the API's message. */
export function jsonClient(options: MailApiOptions, base: string) {
  const doFetch = options.fetch ?? fetch;
  const root = (options.base ?? base).replace(/\/+$/, '');
  const origin = new URL(root).origin;

  async function request<T>(
    method: string,
    path: string,
    body?: unknown,
    headers?: Record<string, string>,
  ): Promise<T> {
    // A path, or a full URL the API handed back (Graph's next links): never another host, which
    // would receive the token.
    const url = /^https?:/i.test(path) ? path : `${root}${path}`;
    if (new URL(url).origin !== origin)
      throw new MailError('The mail service sent a link to another site', 502);
    const res = await doFetch(url, {
      method,
      headers: {
        authorization: `Bearer ${await options.token()}`,
        accept: 'application/json',
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        ...headers,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(30_000),
    });
    const text = await res.text();
    if (!res.ok) {
      let message = `${res.status} ${res.statusText}`.trim();
      try {
        const json = JSON.parse(text) as {
          error?: { message?: string } | string;
          error_description?: string;
        };
        const e = json.error;
        message = (typeof e === 'object' ? e?.message : (json.error_description ?? e)) || message;
      } catch {
        // Not JSON: keep the status.
      }
      throw new MailError(message, res.status);
    }
    return (text ? JSON.parse(text) : undefined) as T;
  }
  return { request, root };
}

/** Run `fn` over `items`, at most `limit` at a time, keeping their order. */
export async function mapLimit<T, R>(
  items: T[],
  limit: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]!);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}
