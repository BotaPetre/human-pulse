import { readFileSync } from 'node:fs';
import { Ajv } from 'ajv';
import { PULSE_MODE_VALUES } from './libraries/pulse/index.ts';
import type { IPulseConfig } from './libraries/pulse/index.ts';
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

const positiveNumberSchema = { type: 'number', exclusiveMinimum: 0 } as const;
const nonNegativeNumberSchema = { type: 'number', minimum: 0 } as const;
const weightSchema = { type: 'integer', minimum: 0 } as const;
const passMarkSchema = { type: 'number', minimum: 0, maximum: 100 } as const;

const pulseConfigSchema = {
  type: 'object',
  required: ['mode', 'passMark', 'checks'],
  additionalProperties: false,
  properties: {
    mode: { type: 'string', enum: PULSE_MODE_VALUES },
    passMark: {
      type: 'object',
      required: ['default', 'byPlatform'],
      additionalProperties: false,
      properties: {
        default: passMarkSchema,
        byPlatform: {
          type: 'object',
          additionalProperties: false,
          properties: {
            android: passMarkSchema,
            ios: passMarkSchema,
            web: passMarkSchema,
          },
        },
      },
    },
    checks: {
      type: 'object',
      required: ['tilt', 'gyroAgreesWithTilt', 'faceDown', 'buzz', 'tremor', 'sampleTiming'],
      additionalProperties: false,
      properties: {
        tilt: {
          type: 'object',
          required: [
            'weight',
            'minReactionMs',
            'maxReactionMs',
            'motionStartDeg',
            'holdToleranceDeg',
            'maxHoldGapMs',
          ],
          additionalProperties: false,
          properties: {
            weight: weightSchema,
            minReactionMs: nonNegativeNumberSchema,
            maxReactionMs: positiveNumberSchema,
            motionStartDeg: positiveNumberSchema,
            holdToleranceDeg: nonNegativeNumberSchema,
            maxHoldGapMs: positiveNumberSchema,
          },
        },
        gyroAgreesWithTilt: {
          type: 'object',
          required: ['weight', 'maxDifferenceDeg'],
          additionalProperties: false,
          properties: {
            weight: weightSchema,
            maxDifferenceDeg: positiveNumberSchema,
          },
        },
        faceDown: {
          type: 'object',
          required: [
            'weight',
            'maxStillMotion',
            'maxFlatDeg',
            'minStartAngleDeg',
            'stillWindowMs',
            'postBuzzSettleMs',
            'earlyGraceMs',
          ],
          additionalProperties: false,
          properties: {
            weight: weightSchema,
            maxStillMotion: positiveNumberSchema,
            maxFlatDeg: positiveNumberSchema,
            minStartAngleDeg: positiveNumberSchema,
            stillWindowMs: positiveNumberSchema,
            postBuzzSettleMs: nonNegativeNumberSchema,
            earlyGraceMs: nonNegativeNumberSchema,
          },
        },
        buzz: {
          type: 'object',
          required: ['weight', 'minCorrelation', 'maxLagMs', 'lagStepMs', 'leadMs', 'afterMs'],
          additionalProperties: false,
          properties: {
            weight: weightSchema,
            minCorrelation: { type: 'number', minimum: -1, maximum: 1 },
            maxLagMs: nonNegativeNumberSchema,
            lagStepMs: positiveNumberSchema,
            leadMs: nonNegativeNumberSchema,
            afterMs: nonNegativeNumberSchema,
          },
        },
        tremor: {
          type: 'object',
          required: [
            'weight',
            'minBandRatio',
            'minWindowMs',
            'maxWindowMs',
            'minSamples',
            'tremorLowHz',
            'tremorHighHz',
            'totalLowHz',
            'totalHighHz',
          ],
          additionalProperties: false,
          properties: {
            weight: weightSchema,
            minBandRatio: { type: 'number', minimum: 0, maximum: 1 },
            minWindowMs: positiveNumberSchema,
            maxWindowMs: positiveNumberSchema,
            minSamples: { type: 'integer', minimum: 2 },
            tremorLowHz: positiveNumberSchema,
            tremorHighHz: positiveNumberSchema,
            totalLowHz: positiveNumberSchema,
            totalHighHz: positiveNumberSchema,
          },
        },
        sampleTiming: {
          type: 'object',
          required: [
            'weight',
            'minIntervalMs',
            'maxIntervalMs',
            'minSamples',
            'minJitterRatio',
            'maxJitterRatio',
          ],
          additionalProperties: false,
          properties: {
            weight: weightSchema,
            minIntervalMs: positiveNumberSchema,
            maxIntervalMs: positiveNumberSchema,
            minSamples: { type: 'integer', minimum: 5 },
            minJitterRatio: nonNegativeNumberSchema,
            maxJitterRatio: nonNegativeNumberSchema,
          },
        },
      },
    },
  },
} as const;

const validatePulseConfig = createPulseConfigValidator();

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

/**
 * Pulse thresholds affect security and false rejections, so they load from one explicit JSON file
 * and startup refuses missing files, unknown fields and weights that do not total exactly 100.
 */
export function loadPulseConfig(env: NodeJS.ProcessEnv): IPulseConfig {
  let configFile: string | URL = new URL('../config/pulse.json', import.meta.url);
  const configuredFile = env.HP_PULSE_CONFIG_FILE;
  if (configuredFile !== undefined && configuredFile !== '') {
    configFile = configuredFile;
  }

  let fileText: string;
  try {
    fileText = readFileSync(configFile, 'utf8');
  } catch {
    throw new Error(`pulse config file is not readable: ${String(configFile)}`);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(fileText);
  } catch {
    throw new Error(`pulse config file is not valid JSON: ${String(configFile)}`);
  }

  if (!validatePulseConfig(parsed)) {
    throw new Error(`pulse config file does not match the required shape: ${String(configFile)}`);
  }

  const config = parsed as IPulseConfig;
  let weightTotal = 0;
  for (const settings of Object.values(config.checks)) {
    weightTotal += settings.weight;
  }
  if (weightTotal !== 100) {
    throw new Error(`pulse check weights must total 100, got ${weightTotal}`);
  }

  validatePulseRanges(config);

  return config;
}

/** Inverted ranges would silently make checks unusable, so startup rejects them as config bugs. */
function validatePulseRanges(config: IPulseConfig): void {
  const invalidRanges: string[] = [];
  if (config.checks.tilt.minReactionMs > config.checks.tilt.maxReactionMs) {
    invalidRanges.push('tilt reaction');
  }
  if (config.checks.tremor.minWindowMs > config.checks.tremor.maxWindowMs) {
    invalidRanges.push('tremor window');
  }
  if (config.checks.tremor.tremorLowHz > config.checks.tremor.tremorHighHz) {
    invalidRanges.push('tremor band');
  }
  if (config.checks.tremor.totalLowHz > config.checks.tremor.totalHighHz) {
    invalidRanges.push('tremor total band');
  }
  if (config.checks.sampleTiming.minIntervalMs > config.checks.sampleTiming.maxIntervalMs) {
    invalidRanges.push('sample interval');
  }
  if (config.checks.sampleTiming.minJitterRatio > config.checks.sampleTiming.maxJitterRatio) {
    invalidRanges.push('sample jitter');
  }
  if (config.checks.faceDown.maxFlatDeg >= config.checks.faceDown.minStartAngleDeg) {
    invalidRanges.push('face-down angle');
  }

  if (invalidRanges.length > 0) {
    throw new Error(`pulse config has inverted ranges: ${invalidRanges.join(', ')}`);
  }
}

/** Keeps Ajv's strict no-coercion behavior aligned with the answer validation used by verify. */
function createPulseConfigValidator() {
  const ajv = new Ajv({ removeAdditional: false, coerceTypes: false });

  return ajv.compile(pulseConfigSchema);
}
