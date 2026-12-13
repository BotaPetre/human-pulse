import Fastify from 'fastify';
import { loadConfig } from './config.ts';
import { registerPingController } from './api/ping.controller.ts';

/**
 * One place that reads the config, wires every controller and starts listening, so the layers
 * themselves never read env vars or know about the server.
 */
async function start(): Promise<void> {
  const config = loadConfig(process.env);

  const app = Fastify({
    logger: true,
    bodyLimit: config.bodyLimitBytes,
  });

  registerPingController(app);

  closeOnShutdownSignal(app);

  await app.listen({ host: config.host, port: config.port });
}

/**
 * Docker sends SIGTERM on stop; closing lets in-flight requests finish instead of being cut off.
 */
function closeOnShutdownSignal(app: ReturnType<typeof Fastify>): void {
  const signals: NodeJS.Signals[] = ['SIGINT', 'SIGTERM'];
  for (const signal of signals) {
    process.once(signal, () => {
      app.log.info({ signal }, 'shutting down');
      void app.close();
    });
  }
}

await start();
