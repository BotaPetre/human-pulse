import Fastify, { type FastifyInstance } from 'fastify';
import type { IExamConfig, IServerConfig } from './config.ts';
import { registerExamController } from './api/exam.controller.ts';
import { registerPingController } from './api/ping.controller.ts';
import { ExamRepository } from './repositories/exam.repository.ts';
import { ExamService } from './services/exam.service.ts';
import { IpRateLimit } from './utils/ip-rate-limit.ts';

// Builds the api: Fastify, the exam repository, service and rate limit, the routes and the
// cleanup timer. It opens no port: main.ts starts listening, and tests use the app in memory.

export interface IAppConfig {
  server: IServerConfig;
  exam: IExamConfig;
}

export interface IAppOptions {
  logger: boolean;
}

const RATE_LIMIT_WINDOW_MS = 60_000;
const CLEANUP_INTERVAL_MS = 30_000;

/**
 * Wires every layer into one Fastify app without listening on a port, so main.ts can start it and
 * tests can call it in memory.
 */
export function buildApp(config: IAppConfig, options: IAppOptions): FastifyInstance {
  const app = Fastify({
    logger: options.logger,
    bodyLimit: config.server.bodyLimitBytes,
    trustProxy: trustProxyHops(config.server.trustProxyHops),
    ajv: {
      // Reject unknown fields and wrong types instead of silently dropping or converting them
      customOptions: { removeAdditional: false, coerceTypes: false },
    },
  });

  const examRepository = new ExamRepository();
  const examService = new ExamService(examRepository, config.exam);
  const examRateLimit = new IpRateLimit(config.exam.rateLimitPerMinute, RATE_LIMIT_WINDOW_MS);

  registerPingController(app);
  registerExamController(app, examService, examRateLimit);

  const cleanupTimer = setInterval(() => {
    examRepository.deleteExpired();
    examRateLimit.deleteOldWindows();
  }, CLEANUP_INTERVAL_MS);
  // Cleanup alone must never keep the process running
  cleanupTimer.unref();
  app.addHook('onClose', async () => {
    clearInterval(cleanupTimer);
  });

  return app;
}

/**
 * Fastify's types don't accept a hop count, so this says it as a function: trust the forwarding
 * header from the nearest `hops` proxies (Caddy is 1), and nothing beyond them that a client could
 * have written itself.
 */
function trustProxyHops(hops: number): (address: string, hop: number) => boolean {
  return (_address, hop) => hop < hops;
}
