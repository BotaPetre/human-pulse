import type { FastifyInstance } from 'fastify';
import { buildApp, type IAppConfig } from '../src/app.ts';

export const VALID_CUSTOMER_REQUEST_GUID = '3f2b8c1e-9a4d-4e7b-8f21-6c0d5a9e1b34';

/** Tests need small limits and no log noise; this builds the real app with those settings. */
export function createTestApp(overrides: Partial<IAppConfig['exam']> = {}, trustProxyHops = 0) {
  const config: IAppConfig = {
    server: { host: '127.0.0.1', port: 0, bodyLimitBytes: 2 * 1024 * 1024, trustProxyHops },
    exam: { maxOpenExams: 10_000, rateLimitPerMinute: 1_000, ...overrides },
  };

  return buildApp(config, { logger: false });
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
    url: '/v1/exam',
    payload: body as object,
    remoteAddress,
    headers,
  });
}
