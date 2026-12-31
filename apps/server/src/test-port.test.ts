import type { FastifyInstance } from 'fastify';
import { describe, expect, it } from 'vitest';
import { listenOnFreePort } from './test-port';

/** A server whose first `listen`s fail as given, then start. */
function servers(failures: string[]) {
  const ports: number[] = [];
  let closed = 0;
  const build = (port: number) => {
    ports.push(port);
    const failure = failures.shift();
    const app = {
      listen: async () => {
        if (failure) throw Object.assign(new Error(failure), { code: failure });
      },
      close: async () => {
        closed += 1;
      },
    } as unknown as FastifyInstance;
    return { app, port };
  };
  return { build, ports, closed: () => closed };
}

describe('listenOnFreePort', () => {
  it('builds the server again for another port when the one it found was taken', async () => {
    const s = servers(['EADDRINUSE', 'EADDRINUSE']);
    const started = await listenOnFreePort(s.build);
    expect(s.ports).toHaveLength(3);
    expect(started.port).toBe(s.ports[2]);
    expect(s.closed()).toBe(2);
  });

  it('gives up after its tries, and at once on any other error', async () => {
    const taken = servers(['EADDRINUSE', 'EADDRINUSE']);
    await expect(listenOnFreePort(taken.build, 2)).rejects.toThrow('EADDRINUSE');
    expect(taken.ports).toHaveLength(2);
    const denied = servers(['EACCES']);
    await expect(listenOnFreePort(denied.build)).rejects.toThrow('EACCES');
    expect(denied.ports).toHaveLength(1);
  });
});
