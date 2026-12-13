import { readPositiveInteger } from './utils/env.ts';

export interface IServerConfig {
  host: string;
  port: number;
  bodyLimitBytes: number;
}

const DEFAULT_HOST = '0.0.0.0';
const DEFAULT_PORT = 8787;
// A run carries up to about 1.1 MB of sensor data, above Fastify's 1 MiB default.
const DEFAULT_BODY_LIMIT_BYTES = 2 * 1024 * 1024;

/**
 * Server settings (address, port, max request size) come from env vars so the same Docker image
 * serves both the hosted and the self-hosted setup. A bad value stops startup instead of running
 * with a surprise default.
 */
export function loadServerConfig(env: NodeJS.ProcessEnv): IServerConfig {
  const host = env.HP_HOST || DEFAULT_HOST;
  const port = readPositiveInteger(env, 'HP_PORT', DEFAULT_PORT);
  const bodyLimitBytes = readPositiveInteger(env, 'HP_BODY_LIMIT_BYTES', DEFAULT_BODY_LIMIT_BYTES);

  return { host, port, bodyLimitBytes };
}
