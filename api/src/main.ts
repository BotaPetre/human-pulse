import Fastify from 'fastify';
import { loadServerConfig } from './config.ts';
import { registerPingController } from './api/ping.controller.ts';

// SIGINT: Ctrl+C in a terminal. SIGTERM: the "please stop" sent by `docker stop`.
const SHUTDOWN_SIGNALS: NodeJS.Signals[] = ['SIGINT', 'SIGTERM'];

/**
 * One place that reads the config, wires every controller and starts listening, so the layers
 * themselves never read env vars or know about the server.
 */
async function start(): Promise<void> {
  const config = loadServerConfig(process.env);

  const app = Fastify({
    logger: true,
    bodyLimit: config.bodyLimitBytes,
  });

  registerPingController(app);

  closeOnShutdownSignal(app);

  await app.listen({ host: config.host, port: config.port });
}

/**
 * Without this, stopping the server (Ctrl+C or `docker stop`) cuts off requests still in
 * progress; closing first lets them finish.
 */
function closeOnShutdownSignal(app: ReturnType<typeof Fastify>): void {
  for (const signal of SHUTDOWN_SIGNALS) {
    process.once(signal, () => {
      app.log.info({ signal }, 'shutting down');
      void app.close();
    });
  }
}

await start();
