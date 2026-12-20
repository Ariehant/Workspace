/**
 * Single sign-on from the desktop (RFC 8252): the system browser signs in with the
 * provider, and the server sends it back to a one-off loopback server here with a
 * one-time code, which only this app can exchange (it holds the PKCE verifier).
 */
import { createHash, randomBytes } from 'node:crypto';
import { credentialUrlProblem } from '@workspace/hub/client';
import { LoopbackError, startLoopback } from '../loopback-oauth';
import type { ServerApi } from './api';
import { ApiError } from './api';

const TIMEOUT_MS = 5 * 60_000;

export async function signInWithBrowser(
  api: ServerApi,
  provider: string,
  deviceName: string,
  openExternal: (url: string) => Promise<void>,
  invite?: string,
) {
  // The one-time code is exchanged with this server: only over HTTPS (or on this computer).
  const insecure = credentialUrlProblem(api.baseUrl);
  if (insecure) throw new ApiError(0, 'insecure', insecure);
  const verifier = randomBytes(32).toString('base64url');
  const challenge = createHash('sha256').update(verifier).digest('base64url');

  // One answer, on 127.0.0.1 only: the server sends the challenge back as its `state`, so
  // the listener takes the answer to this sign-in and nothing else, then closes. A server
  // from before that sends no state: still taken, since its code is useless without the
  // verifier only this app holds; a wrong state is always refused.
  const loopback = await startLoopback({ timeoutMs: TIMEOUT_MS });
  let code: string;
  try {
    const query = new URLSearchParams({
      client: 'desktop',
      port: String(loopback.port),
      challenge,
      device: deviceName,
      ...(invite ? { invite } : {}),
    });
    // Waiting before the browser opens: an answer that comes back while it's still opening
    // (or a browser that waits for it) is taken, not held.
    const answer = loopback.wait(challenge, { allowMissingState: true });
    await openExternal(
      `${api.baseUrl}/api/auth/oidc/${encodeURIComponent(provider)}/start?${query}`,
    );
    ({ code } = await answer);
  } catch (error) {
    loopback.close();
    if (!(error instanceof LoopbackError)) throw error;
    if (error.code === 'timeout') {
      throw new ApiError(0, 'timeout', 'The sign-in in the browser took too long.');
    }
    throw new ApiError(
      403,
      'sso_failed',
      error.code === 'refused' ? error.message : 'Sign-in failed.',
    );
  }
  return api.exchange(code, verifier, deviceName);
}
