import type { FastifyReply, FastifyRequest, onRequestAsyncHookHandler } from 'fastify';
import { API_ERROR } from '../../domain/api-error.ts';
import { HTTP_STATUS } from '../../http-status.ts';
import type { IpRateLimit } from '../../utils/ip-rate-limit.ts';

/** Counts one IP before the body is read, so repeated floods stay cheap. */
export function createIpRateLimitHook(
  rateLimit: IpRateLimit,
  rateLimitHitMessage: string,
): onRequestAsyncHookHandler {
  return async function limitPerIp(request: FastifyRequest, reply: FastifyReply): Promise<void> {
    const result = rateLimit.take(request.ip);
    if (!result.allowed) {
      request.log.warn({ ip: request.ip }, rateLimitHitMessage);
      await reply
        .code(HTTP_STATUS.TOO_MANY_REQUESTS)
        .header('Retry-After', String(result.retryAfterSeconds))
        .send({ error: API_ERROR.TOO_MANY_REQUESTS });
    }
  };
}
