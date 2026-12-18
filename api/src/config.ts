import {
  readNonNegativeInteger,
  readPositiveInteger,
  readRequiredSha256Hex,
  readUrl,
} from './utils/env.ts';

export interface IServerConfig {
  host: string;
  port: number;
  bodyLimitBytes: number;
  trustProxyHops: number;
}

export interface IExamConfig {
  maxOpenExams: number;
  rateLimitPerMinute: number;
}

export interface IDeviceProofConfig {
  url: string;
  timeoutMs: number;
}

export interface IVerifyConfig {
  rateLimitPerMinute: number;
  answerMaxBytes: number;
  androidAppSigningCertSha256: string;
}

const DEFAULT_HOST = '0.0.0.0';
const DEFAULT_PORT = 8787;
// A run carries up to about 1.1 MB of sensor data, above Fastify's 1 MiB default.
const DEFAULT_BODY_LIMIT_BYTES = 2 * 1024 * 1024;
// 0: use the address the request came from. Behind Caddy it is 1, so the api sees the phone's IP.
const DEFAULT_TRUST_PROXY_HOPS = 0;
const DEFAULT_MAX_OPEN_EXAMS = 10_000;
const DEFAULT_EXAM_RATE_LIMIT_PER_MINUTE = 30;
const DEFAULT_DEVICE_PROOF_URL = 'http://127.0.0.1:8788';
// An inspection takes about 1 ms; anything near this limit means the service is in trouble.
const DEFAULT_DEVICE_PROOF_TIMEOUT_MS = 2000;
const DEFAULT_VERIFY_RATE_LIMIT_PER_MINUTE = 30;
const DEFAULT_ANSWER_MAX_BYTES = 2 * 1024 * 1024;

/**
 * Server settings (address, port, max request size) come from env vars so the same Docker image
 * serves both the hosted and the self-hosted setup. A bad value stops startup instead of running
 * with a surprise default.
 */
export function loadServerConfig(env: NodeJS.ProcessEnv): IServerConfig {
  const host = env.HP_HOST || DEFAULT_HOST;
  const port = readPositiveInteger(env, 'HP_PORT', DEFAULT_PORT);
  const bodyLimitBytes = readPositiveInteger(env, 'HP_BODY_LIMIT_BYTES', DEFAULT_BODY_LIMIT_BYTES);
  const trustProxyHops = readNonNegativeInteger(
    env,
    'HP_TRUST_PROXY_HOPS',
    DEFAULT_TRUST_PROXY_HOPS,
  );

  return { host, port, bodyLimitBytes, trustProxyHops };
}

/**
 * Anyone can start an exam, so these limits keep one IP, or everyone together, from filling
 * memory.
 */
export function loadExamConfig(env: NodeJS.ProcessEnv): IExamConfig {
  const maxOpenExams = readPositiveInteger(env, 'HP_MAX_OPEN_EXAMS', DEFAULT_MAX_OPEN_EXAMS);
  const rateLimitPerMinute = readPositiveInteger(
    env,
    'HP_EXAM_RATE_LIMIT_PER_MINUTE',
    DEFAULT_EXAM_RATE_LIMIT_PER_MINUTE,
  );

  return { maxOpenExams, rateLimitPerMinute };
}

/**
 * Where the Kotlin android-device-proof service lives and how long to wait for it. Locally it runs next to
 * the api on 127.0.0.1; in Docker, Compose points this at the android-device-proof container.
 */
export function loadDeviceProofConfig(env: NodeJS.ProcessEnv): IDeviceProofConfig {
  const url = readUrl(env, 'HP_ANDROID_DEVICE_PROOF_URL', DEFAULT_DEVICE_PROOF_URL);
  const timeoutMs = readPositiveInteger(
    env,
    'HP_ANDROID_DEVICE_PROOF_TIMEOUT_MS',
    DEFAULT_DEVICE_PROOF_TIMEOUT_MS,
  );

  return { url, timeoutMs };
}

/**
 * Verification requests can consume significant CPU and network resources, so their rate and size
 * limits are established before traffic starts. The Android signing pin is required because
 * running proof verification without it would be insecure.
 */
export function loadVerifyConfig(env: NodeJS.ProcessEnv): IVerifyConfig {
  const rateLimitPerMinute = readPositiveInteger(
    env,
    'HP_VERIFY_RATE_LIMIT_PER_MINUTE',
    DEFAULT_VERIFY_RATE_LIMIT_PER_MINUTE,
  );
  const answerMaxBytes = readPositiveInteger(env, 'HP_ANSWER_MAX_BYTES', DEFAULT_ANSWER_MAX_BYTES);
  const androidAppSigningCertSha256 = readRequiredSha256Hex(
    env,
    'HP_ANDROID_APP_SIGNING_CERT_SHA256',
  );

  return { rateLimitPerMinute, answerMaxBytes, androidAppSigningCertSha256 };
}
