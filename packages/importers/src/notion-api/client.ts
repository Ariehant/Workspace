/**
 * A client for Notion's public API (api.notion.com), for moving a workspace out of Notion.
 *
 * It keeps under Notion's limit (about 3 requests a second) with a token bucket, waits for
 * `Retry-After` on a `429`, retries a `5xx` or a dropped connection a few times, and turns
 * failures into `NotionApiError`s with a message fit to show. The token goes only to the API's
 * origin, in the Authorization header, and never into an error or a log line.
 */

export const NOTION_API = 'https://api.notion.com';
export const NOTION_VERSION = '2026-12-01';

export type NotionErrorCode =
  | 'unauthorized'
  | 'restricted_resource'
  | 'object_not_found'
  | 'validation_error'
  | 'rate_limited'
  | 'internal_server_error'
  | 'service_unavailable'
  | 'network'
  | (string & {});

export class NotionApiError extends Error {
  constructor(
    readonly code: NotionErrorCode,
    message: string,
    readonly status: number | null = null,
  ) {
    super(message);
    this.name = 'NotionApiError';
  }
}

type Sleep = (ms: number) => Promise<void>;
const realSleep: Sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Requests a second on average, with bursts: `take()` waits until a request may go. */
export class TokenBucket {
  private tokens: number;
  private last: number;
  private queue: Promise<void> = Promise.resolve();

  constructor(
    private readonly perSecond: number,
    private readonly burst: number,
    private readonly now: () => number = Date.now,
    private readonly sleep: Sleep = realSleep,
  ) {
    this.tokens = burst;
    this.last = now();
  }

  take(): Promise<void> {
    const turn = this.queue.then(async () => {
      for (;;) {
        const now = this.now();
        this.tokens = Math.min(
          this.burst,
          this.tokens + ((now - this.last) / 1000) * this.perSecond,
        );
        this.last = now;
        if (this.tokens >= 1) {
          this.tokens -= 1;
          return;
        }
        await this.sleep(Math.ceil(((1 - this.tokens) / this.perSecond) * 1000));
      }
    });
    this.queue = turn.catch(() => {});
    return turn;
  }
}

export interface NotionClientOptions {
  token: string;
  /** The API's origin (tests point it at a fake). */
  base?: string;
  fetch?: typeof fetch;
  sleep?: Sleep;
  /** Requests a second (default 3). */
  perSecond?: number;
}

const MAX_TRIES = 4;

/** What a failed status means, in words for the person importing. */
function messageFor(status: number, code: string | undefined, raw: string | undefined): string {
  if (status === 401 || code === 'unauthorized')
    return "Notion didn't accept the token. Copy it again from the integration's page (it starts with ntn_).";
  if (status === 403 || code === 'restricted_resource')
    return "The integration can't read this. Give it “Read content” (and “Read user information”) on its page in Notion.";
  if (status === 404 || code === 'object_not_found')
    return 'Notion says this page is gone or not shared with the integration.';
  return raw ? `Notion: ${raw}` : `Notion answered ${status}.`;
}

export class NotionClient {
  private readonly base: string;
  private readonly fetchFn: typeof fetch;
  private readonly sleep: Sleep;
  private readonly bucket: TokenBucket;
  /** Requests made (for the report and tests). */
  requests = 0;

  constructor(private readonly options: NotionClientOptions) {
    this.base = (options.base ?? NOTION_API).replace(/\/+$/, '');
    this.fetchFn = options.fetch ?? fetch;
    this.sleep = options.sleep ?? realSleep;
    this.bucket = new TokenBucket(options.perSecond ?? 3, 10, Date.now, this.sleep);
  }

  get<T>(path: string, query?: Record<string, string | undefined>): Promise<T> {
    const params = new URLSearchParams();
    for (const [k, v] of Object.entries(query ?? {})) if (v !== undefined) params.set(k, v);
    const qs = params.toString();
    return this.request<T>('GET', qs ? `${path}?${qs}` : path);
  }

  post<T>(path: string, body: unknown): Promise<T> {
    return this.request<T>('POST', path, body);
  }

  /** Every item of a paginated list (`results`, `has_more`, `next_cursor`). */
  async all<T>(
    method: 'GET' | 'POST',
    path: string,
    body: Record<string, unknown> = {},
    key = 'results',
  ): Promise<T[]> {
    const out: T[] = [];
    let cursor: string | undefined;
    for (;;) {
      const page =
        method === 'GET'
          ? await this.get<Record<string, unknown>>(path, {
              ...(body as Record<string, string>),
              page_size: '100',
              start_cursor: cursor,
            })
          : await this.post<Record<string, unknown>>(path, {
              ...body,
              page_size: 100,
              ...(cursor ? { start_cursor: cursor } : {}),
            });
      out.push(...((page[key] as T[] | undefined) ?? []));
      if (!page.has_more || typeof page.next_cursor !== 'string') return out;
      cursor = page.next_cursor;
    }
  }

  private async request<T>(method: string, path: string, body?: unknown): Promise<T> {
    let lastError: NotionApiError | null = null;
    for (let attempt = 0; attempt < MAX_TRIES; attempt++) {
      await this.bucket.take();
      this.requests++;
      let response: Response;
      try {
        response = await this.fetchFn(`${this.base}/v1/${path.replace(/^\/+/, '')}`, {
          method,
          headers: {
            Authorization: `Bearer ${this.options.token}`,
            'Notion-Version': NOTION_VERSION,
            ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
          },
          body: body !== undefined ? JSON.stringify(body) : undefined,
          redirect: 'error',
        });
      } catch {
        lastError = new NotionApiError(
          'network',
          "Couldn't reach Notion. Check the internet connection.",
        );
        await this.sleep(1000 * 2 ** attempt);
        continue;
      }
      if (response.ok) return (await response.json()) as T;
      const data = (await response.json().catch(() => ({}))) as {
        code?: string;
        message?: string;
      };
      const error = new NotionApiError(
        data.code ?? String(response.status),
        messageFor(response.status, data.code, data.message),
        response.status,
      );
      if (response.status === 429) {
        const wait = Number(response.headers.get('retry-after'));
        await this.sleep(Number.isFinite(wait) && wait > 0 ? wait * 1000 : 1000 * 2 ** attempt);
        lastError = error;
        continue;
      }
      if (response.status >= 500) {
        lastError = error;
        await this.sleep(1000 * 2 ** attempt);
        continue;
      }
      throw error;
    }
    throw lastError ?? new NotionApiError('network', "Couldn't reach Notion.");
  }

  /** Download a file Notion hosts (its URLs expire within the hour: fetched straight away). */
  async download(url: string, maxBytes: number): Promise<Uint8Array | null> {
    if (!/^https:\/\//.test(url) && !url.startsWith(this.base)) return null;
    try {
      const response = await this.fetchFn(url, { redirect: 'follow' });
      if (!response.ok) return null;
      const length = Number(response.headers.get('content-length'));
      if (Number.isFinite(length) && length > maxBytes) return null;
      const bytes = new Uint8Array(await response.arrayBuffer());
      return bytes.length > maxBytes ? null : bytes;
    } catch {
      return null;
    }
  }
}
