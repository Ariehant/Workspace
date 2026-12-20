/**
 * A one-off loopback listener for a sign-in in the system browser (RFC 8252): on 127.0.0.1
 * only, on a port the system picks, for exactly one answer. The browser is sent back to
 * `http://127.0.0.1:<port>/callback?code=…&state=…`; the first answer at /callback is taken
 * if its `state` is the one this sign-in started with, refused otherwise, and either way the
 * listener closes (its connections too). Other paths get a 404 and change nothing. It also
 * closes when nobody answers in time.
 */
import { createHash, timingSafeEqual } from 'node:crypto';
import { createServer, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

export const LOOPBACK_TIMEOUT_MS = 5 * 60_000;

export class LoopbackError extends Error {
  constructor(
    readonly code: 'timeout' | 'state' | 'refused' | 'closed',
    message: string,
  ) {
    super(message);
  }
}

export interface LoopbackAnswer {
  code: string;
  state: string;
}

export interface Loopback {
  port: number;
  /** Where the browser comes back to. */
  redirectUri: string;
  /**
   * The answer to the sign-in started with `expectedState` (once; the same promise after).
   * `allowMissingState`: also take an answer with no state at all (a server from before it
   * sent one); a wrong state is still refused. Only for codes bound to a PKCE verifier.
   */
  wait(expectedState: string, options?: { allowMissingState?: boolean }): Promise<LoopbackAnswer>;
  close(): void;
}

const digest = (s: string) => createHash('sha256').update(s).digest();
const sameState = (a: string, b: string) => !!a && !!b && timingSafeEqual(digest(a), digest(b));

const escapeHtml = (text: string) => text.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const page = (title: string, message: string) =>
  `<!doctype html><meta charset="utf-8"><title>${escapeHtml(title)}</title>` +
  `<body style="font:16px system-ui;max-width:32rem;margin:15vh auto;padding:0 1rem">` +
  `<h1 style="font-size:1.4rem">${escapeHtml(title)}</h1><p>${escapeHtml(message)}</p>`;

const HEADERS = {
  'content-type': 'text/html; charset=utf-8',
  'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'",
  'cache-control': 'no-store',
  'referrer-policy': 'no-referrer',
  connection: 'close',
};

export async function startLoopback(options: { timeoutMs?: number } = {}): Promise<Loopback> {
  let settled = false;
  let resolveAnswer!: (answer: LoopbackAnswer) => void;
  let rejectAnswer!: (error: Error) => void;
  const answer = new Promise<LoopbackAnswer>((resolve, reject) => {
    resolveAnswer = resolve;
    rejectAnswer = reject;
  });
  // Nobody may be waiting yet when it fails (a timeout before `wait`): not an unhandled one.
  answer.catch(() => {});
  let expected: string | null = null;
  let allowMissing = false;
  /** An answer that came before `wait` said which state to expect. */
  let early: { params: URLSearchParams; res: ServerResponse } | null = null;

  const server = createServer((request, res) => {
    const url = new URL(request.url ?? '/', 'http://127.0.0.1');
    if (settled || request.method !== 'GET' || url.pathname !== '/callback') {
      res.writeHead(404, HEADERS).end(page('Not found', ''));
      return;
    }
    if (expected === null) {
      if (early) {
        res.writeHead(409, HEADERS).end(page('Sign-in in progress', 'Go back to Workspace.'));
        return;
      }
      early = { params: url.searchParams, res };
      return;
    }
    take(url.searchParams, res);
  });

  function take(params: URLSearchParams, res: ServerResponse) {
    const state = params.get('state') ?? '';
    const code = params.get('code');
    const error = params.get('error');
    let outcome: LoopbackAnswer | LoopbackError;
    let status = 200;
    let shown: [string, string];
    if (!(allowMissing && !params.has('state')) && !sameState(state, expected!)) {
      status = 400;
      shown = ['Not signed in', 'This sign-in wasn’t started here. Start it again in Workspace.'];
      outcome = new LoopbackError('state', 'The sign-in came back with the wrong state.');
    } else if (!code) {
      status = 400;
      shown = ['Not signed in', 'Go back to Workspace to try again.'];
      outcome = new LoopbackError('refused', error ? error.slice(0, 300) : 'Sign-in failed.');
    } else {
      shown = ['Signed in', 'You can close this tab and go back to Workspace.'];
      outcome = { code, state };
    }
    // Answer the browser, then close everything once that answer is out.
    res.writeHead(status, HEADERS).end(page(...shown), () => shut());
    settle(outcome);
  }

  function settle(outcome: LoopbackAnswer | LoopbackError) {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    if (outcome instanceof Error) rejectAnswer(outcome);
    else resolveAnswer(outcome);
  }

  function shut() {
    server.close();
    server.closeAllConnections();
  }

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });
  server.on('error', (error) => {
    settle(new LoopbackError('closed', error.message));
    shut();
  });
  const timer = setTimeout(() => {
    settle(new LoopbackError('timeout', 'The sign-in in the browser took too long.'));
    early?.res.writeHead(408, HEADERS).end(page('Too late', 'Start the sign-in again.'));
    shut();
  }, options.timeoutMs ?? LOOPBACK_TIMEOUT_MS);
  timer.unref?.();

  const { port } = server.address() as AddressInfo;
  return {
    port,
    redirectUri: `http://127.0.0.1:${port}/callback`,
    wait(expectedState: string, waitOptions = {}) {
      if (expected === null && !settled) {
        expected = expectedState;
        allowMissing = waitOptions.allowMissingState === true;
        if (early) {
          const { params, res } = early;
          early = null;
          take(params, res);
        }
      }
      return answer;
    },
    close() {
      settle(new LoopbackError('closed', 'The sign-in was cancelled.'));
      early?.res.writeHead(410, HEADERS).end(page('Cancelled', 'Go back to Workspace.'));
      shut();
    },
  };
}
