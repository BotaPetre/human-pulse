import type { FastifyInstance } from 'fastify';
import { LOG_MESSAGE } from './log-messages.ts';
import { buildApp } from './app.ts';
import {
  loadDeviceProofConfig,
  loadExamConfig,
  loadServerConfig,
  loadPulseConfig,
  loadVerifyConfig,
} from './config.ts';

// SIGINT: Ctrl+C in a terminal. SIGTERM: the "please stop" sent by `docker stop`.
const SHUTDOWN_SIGNALS: NodeJS.Signals[] = ['SIGINT', 'SIGTERM'];

/**
 * The only place that reads env vars and opens a port, so the layers themselves never read env
 * vars or know about the server.
 */
async function start(): Promise<void> {
  const server = loadServerConfig(process.env);
  const exam = loadExamConfig(process.env);
  const deviceProof = loadDeviceProofConfig(process.env);
  const verify = loadVerifyConfig(process.env);
  const pulse = loadPulseConfig(process.env);

  const app = buildApp({ server, exam, deviceProof, verify, pulse }, { logger: true });

  closeOnShutdownSignal(app);

  await app.listen({ host: server.host, port: server.port });
}

/**
 * Without this, stopping the server (Ctrl+C or `docker stop`) cuts off requests still in
 * progress; closing first lets them finish.
 */
function closeOnShutdownSignal(app: FastifyInstance): void {
  for (const signal of SHUTDOWN_SIGNALS) {
    process.once(signal, () => {
      app.log.info({ signal }, LOG_MESSAGE.SHUTTING_DOWN);
      void app.close();
    });
  }
}

await start();
