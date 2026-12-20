import { request } from 'node:http';
import { describe, expect, it } from 'vitest';
import { LoopbackError, startLoopback } from './loopback-oauth';

/** A browser coming back (a raw request: fetch keeps connections alive). */
function get(port: number, path: string) {
  return new Promise<{ status: number; body: string; headers: Record<string, unknown> }>(
    (resolve, reject) => {
      const req = request({ host: '127.0.0.1', port, path, agent: false }, (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (c: string) => (body += c));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body, headers: res.headers }));
      });
      req.on('error', reject);
      req.end();
    },
  );
}

const refused = (port: number) =>
  get(port, '/callback?code=x&state=s').then(
    () => false,
    () => true,
  );

describe('the loopback listener for browser sign-ins', () => {
  it('takes one answer with the right state, then closes', async () => {
    const lb = await startLoopback();
    expect(lb.redirectUri).toBe(`http://127.0.0.1:${lb.port}/callback`);
    const waiting = lb.wait('state-1');
    // Other paths change nothing.
    expect((await get(lb.port, '/favicon.ico')).status).toBe(404);
    const res = await get(lb.port, '/callback?code=c-1&state=state-1');
    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.body).toContain('Signed in');
    await expect(waiting).resolves.toEqual({ code: 'c-1', state: 'state-1' });
    // Single use: nobody can hand it another answer.
    await expect.poll(() => refused(lb.port)).toBe(true);
  });

  it('refuses an answer to a sign-in it didn’t start, and closes', async () => {
    const lb = await startLoopback();
    const waiting = lb.wait('state-1');
    const res = await get(lb.port, '/callback?code=evil&state=state-2');
    expect(res.status).toBe(400);
    await expect(waiting).rejects.toMatchObject({ code: 'state' });
    await expect.poll(() => refused(lb.port)).toBe(true);
  });

  it('refuses an answer without a state, and says why a sign-in was refused', async () => {
    const lb = await startLoopback();
    const waiting = lb.wait('state-1');
    expect((await get(lb.port, '/callback?code=evil')).status).toBe(400);
    await expect(waiting).rejects.toBeInstanceOf(LoopbackError);

    const lb2 = await startLoopback();
    const waiting2 = lb2.wait('s');
    expect((await get(lb2.port, '/callback?error=access_denied&state=s')).status).toBe(400);
    await expect(waiting2).rejects.toMatchObject({ code: 'refused', message: 'access_denied' });
  });

  it('takes a stateless answer only when asked (an older server), never a wrong state', async () => {
    const lb = await startLoopback();
    const waiting = lb.wait('state-1', { allowMissingState: true });
    expect((await get(lb.port, '/callback?code=c-1')).status).toBe(200);
    await expect(waiting).resolves.toEqual({ code: 'c-1', state: '' });

    const lb2 = await startLoopback();
    const waiting2 = lb2.wait('state-1', { allowMissingState: true });
    expect((await get(lb2.port, '/callback?code=evil&state=other')).status).toBe(400);
    await expect(waiting2).rejects.toMatchObject({ code: 'state' });
  });

  it('keeps an answer that came before it knew the state', async () => {
    const lb = await startLoopback();
    const early = get(lb.port, '/callback?code=c&state=s');
    await new Promise((r) => setTimeout(r, 50));
    await expect(lb.wait('s')).resolves.toEqual({ code: 'c', state: 's' });
    expect((await early).status).toBe(200);
  });

  it('closes when nobody answers in time', async () => {
    const lb = await startLoopback({ timeoutMs: 100 });
    await expect(lb.wait('s')).rejects.toMatchObject({ code: 'timeout' });
    await expect.poll(() => refused(lb.port)).toBe(true);
  });

  it('closes when cancelled', async () => {
    const lb = await startLoopback();
    const waiting = lb.wait('s');
    lb.close();
    await expect(waiting).rejects.toMatchObject({ code: 'closed' });
    await expect.poll(() => refused(lb.port)).toBe(true);
  });
});
