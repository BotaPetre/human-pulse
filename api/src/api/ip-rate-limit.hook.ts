import type { FastifyReply, FastifyRequest, onRequestAsyncHookHandler } from 'fastify';
import type { IpRateLimit } from '../utils/ip-rate-limit.ts';

/** Counts one IP before the body is read, so repeated floods stay cheap. */
export function createIpRateLimitHook(
  rateLimit: IpRateLimit,
  label: string,
): onRequestAsyncHookHandler {
  return async function limitPerIp(request: FastifyRequest, reply: FastifyReply): Promise<void> {
    const result = rateLimit.take(request.ip);
    if (!result.allowed) {
      request.log.warn({ ip: request.ip }, `${label} rate limit hit`);
      await reply
        .code(429)
        .header('Retry-After', String(result.retryAfterSeconds))
        .send({ error: 'too-many-requests' });
    }
  };
}
