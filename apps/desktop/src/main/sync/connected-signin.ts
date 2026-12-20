/**
 * Connecting one's own account to an app (Integrations) from the desktop, with no developer
 * credentials: the server's built-in client signs in in the system browser, and comes back
 * to a one-off loopback listener here (`loopback-oauth.ts`), which hands the code to the
 * server as this person. The server keeps the PKCE verifier and swaps the code; tokens never
 * reach this app or its pages.
 *
 * 1. Listen on 127.0.0.1 (a port the system picks).
 * 2. `POST plugins/<id>/connect {desktopPort}`: where to sign in, its `state` in it.
 * 3. Open that in the browser (https, or a provider on this computer).
 * 4. Take the one answer whose state is that `state`.
 * 5. `POST plugins/oauth/loopback-finish {state, code}`: who signed in.
 */
import { LoopbackError, startLoopback } from '../loopback-oauth';

export interface ConnectedSignIn {
  pluginId: string;
  app: string | null;
  /** The account that signed in, as the app says (null when it shares no address). */
  account: string | null;
}

export interface ConnectedSignInDeps {
  /** The workspace's API with this person's token: `path` is under the workspace. */
  call(method: 'POST', path: string, body: unknown): Promise<unknown>;
  openExternal(url: string): Promise<void>;
  timeoutMs?: number;
}

export class ConnectedSignInError extends Error {}

/** Only a web sign-in page: https, or a provider on this computer (tests, local servers). */
export function sendableSignInUrl(url: string): URL | null {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (parsed.protocol === 'https:') return parsed;
  if (parsed.protocol === 'http:' && parsed.hostname === '127.0.0.1') return parsed;
  return null;
}

export async function connectedSignIn(
  deps: ConnectedSignInDeps,
  pluginId: string,
): Promise<ConnectedSignIn> {
  const loopback = await startLoopback({ timeoutMs: deps.timeoutMs });
  try {
    const started = (await deps.call('POST', `plugins/${pluginId}/connect`, {
      desktopPort: loopback.port,
    })) as { authorizationUrl?: unknown; name?: unknown };
    if (typeof started?.authorizationUrl !== 'string') {
      // Nothing to sign in to (its tokens still work): connected already.
      loopback.close();
      return {
        pluginId,
        app: typeof started?.name === 'string' ? started.name : null,
        account: null,
      };
    }
    const url = sendableSignInUrl(started.authorizationUrl);
    const state = url?.searchParams.get('state');
    if (!url || !state) {
      throw new ConnectedSignInError('The app’s sign-in page isn’t one Workspace can open.');
    }
    // It must come back to this listener, or the answer would go elsewhere.
    const redirect = url.searchParams.get('redirect_uri');
    if (redirect !== loopback.redirectUri) {
      throw new ConnectedSignInError('The sign-in wouldn’t come back to this app.');
    }
    // Waiting before the browser opens (an answer while it's still opening is taken).
    const waiting = loopback.wait(state);
    await deps.openExternal(url.href);
    const answer = await waiting;
    const done = (await deps.call('POST', 'plugins/oauth/loopback-finish', answer)) as {
      pluginId?: unknown;
      app?: unknown;
      account?: unknown;
    };
    return {
      pluginId: typeof done.pluginId === 'string' ? done.pluginId : pluginId,
      app: typeof done.app === 'string' ? done.app : null,
      account: typeof done.account === 'string' ? done.account : null,
    };
  } catch (error) {
    loopback.close();
    if (error instanceof LoopbackError) {
      throw new ConnectedSignInError(
        error.code === 'timeout'
          ? 'The sign-in in the browser took too long. Try again.'
          : error.code === 'refused'
            ? `The app didn’t allow the sign-in (${error.message}).`
            : error.code === 'state'
              ? 'The browser came back from another sign-in. Try again.'
              : 'The sign-in was cancelled.',
      );
    }
    throw error;
  }
}
