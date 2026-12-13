import type { FastifyInstance } from 'fastify';

/**
 * Docker and Caddy need a cheap way to tell whether the server is up, without touching any
 * exam logic or storage.
 */
export function registerPingController(app: FastifyInstance): void {
  app.get('/ping', async () => {
    return { status: 'ok' };
  });
}
