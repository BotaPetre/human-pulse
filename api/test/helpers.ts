import type { FastifyInstance } from 'fastify';
import { buildApp, type IAppConfig, type IAppOptions } from '../src/app.ts';
import { loadPulseConfig } from '../src/config.ts';
import type { IProofChecker } from '../src/services/proof/android.proof.ts';

export const VALID_CUSTOMER_REQUEST_GUID = '3f2b8c1e-9a4d-4e7b-8f21-6c0d5a9e1b34';
const TEST_PULSE_CONFIG = loadPulseConfig({});
// Tiny answers cannot pass pulse, so shadow mode keeps these proof tests focused on their own behavior.
TEST_PULSE_CONFIG.mode = 'shadow';

export const TEST_ANDROID_APP_SIGNING_CERT_SHA256 =
  '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';

export interface ITestAppOptions {
  exam?: Partial<IAppConfig['exam']>;
  verify?: Partial<IAppConfig['verify']>;
  trustProxyHops?: number;
  bodyLimitBytes?: number;
  proofChecker?: IProofChecker;
  pulse?: IAppConfig['pulse'] | undefined;
}

/** Tests need small limits and no log noise; this builds the real app with those settings. */
export function createTestAppWithOptions(options: ITestAppOptions = {}) {
  const examOverrides = options.exam ?? {};
  const verifyOverrides = options.verify ?? {};
  const trustProxyHops = options.trustProxyHops ?? 0;
  const bodyLimitBytes = options.bodyLimitBytes ?? 2 * 1024 * 1024;
  const config: IAppConfig = {
    server: { host: '127.0.0.1', port: 0, bodyLimitBytes, trustProxyHops },
    exam: { maxOpenExams: 10_000, rateLimitPerMinute: 1_000, ...examOverrides },
    deviceProof: { url: 'http://127.0.0.1:8788', timeoutMs: 2000 },
    verify: {
      rateLimitPerMinute: 1_000,
      answerMaxBytes: 2 * 1024 * 1024,
      androidAppSigningCertSha256: TEST_ANDROID_APP_SIGNING_CERT_SHA256,
      ...verifyOverrides,
    },
    pulse: pulseConfig(options),
  };
  const appOptions: IAppOptions = { logger: false };
  if (options.proofChecker !== undefined) {
    appOptions.proofChecker = options.proofChecker;
  }

  return buildApp(config, appOptions);
}

/** Tests can override the mode while retaining the validated default thresholds. */
function pulseConfig(options: ITestAppOptions): IAppConfig['pulse'] {
  if (options.pulse !== undefined) {
    return options.pulse;
  }

  return TEST_PULSE_CONFIG;
}

/** Exam tests created before verify still only need exam overrides and a proxy hop count. */
export function createTestApp(overrides: Partial<IAppConfig['exam']> = {}, trustProxyHops = 0) {
  return createTestAppWithOptions({ exam: overrides, trustProxyHops });
}

/** Most tests only care about the answer to one exam request from a given IP. */
export function postExam(
  app: FastifyInstance,
  body: unknown,
  remoteAddress = '203.0.113.1',
  headers: Record<string, string> = {},
) {
  return app.inject({
    method: 'POST',
    url: '/v1/start-exam',
    payload: body as object,
    remoteAddress,
    headers,
  });
}
