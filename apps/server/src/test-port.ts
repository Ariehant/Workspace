/** A server for a test on a port its config must name before it starts (PUBLIC_URL). */
import { createServer, type AddressInfo } from 'node:net';
import type { FastifyInstance } from 'fastify';

/** A port nothing listens on just now (another test can take it before it's used). */
export const freePort = () =>
  new Promise<number>((resolve, reject) => {
    const s = createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address() as AddressInfo;
      s.close(() => resolve(port));
    });
  });

/**
 * Builds a server for a free port and starts it there. The port is free when found, but tests
 * run side by side, and another one can take it before this listens: then (EADDRINUSE) the
 * server is closed and built again for another port.
 */
export async function listenOnFreePort<T extends { app: FastifyInstance }>(
  build: (port: number) => T,
  tries = 5,
): Promise<T & { port: number }> {
  for (let attempt = 1; ; attempt++) {
    const port = await freePort();
    const built = build(port);
    try {
      await built.app.listen({ host: '127.0.0.1', port });
      return { ...built, port };
    } catch (error) {
      await built.app.close();
      if ((error as NodeJS.ErrnoException).code !== 'EADDRINUSE' || attempt >= tries) throw error;
    }
  }
}
