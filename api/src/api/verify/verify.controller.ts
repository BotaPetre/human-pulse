import { API_ERROR } from '../../domain/api-error.ts';
import { HTTP_STATUS } from '../../http-status.ts';
import { LOG_MESSAGE } from '../../log-messages.ts';
import type { FastifyInstance } from 'fastify';
import { type IVerifyRequest, type VerifyService } from '../../services/verify.service.ts';
import { createIpRateLimitHook } from '../hooks/ip-rate-limit.hook.ts';
import type { IpRateLimit } from '../../utils/ip-rate-limit.ts';
import { createVerifyBodyDecoder } from './verify-body-encoding.hook.ts';
import { registerVerifyErrorHandler } from './verify.error-handler.ts';
import { createVerifyBodySchema } from './verify.schema.ts';

export interface IVerifyControllerLimits {
  compressedBodyLimitBytes: number;
  answerMaxBytes: number;
}

/** Checks the phone's device proof, signed answer bytes, and physical-task answer. */
export function registerVerifyController(
  app: FastifyInstance,
  verifyService: VerifyService,
  rateLimit: IpRateLimit,
  limits: IVerifyControllerLimits,
): void {
  const decodeBody = createVerifyBodyDecoder(
    limits.compressedBodyLimitBytes,
    limits.answerMaxBytes,
  );

  app.register((scope, _options, done) => {
    registerVerifyErrorHandler(scope);

    scope.post<{ Body: IVerifyRequest }>(
      '/v1/verify-exam',
      {
        schema: { body: createVerifyBodySchema(limits.answerMaxBytes) },
        attachValidation: true,
        onRequest: createIpRateLimitHook(rateLimit, LOG_MESSAGE.VERIFY_RATE_LIMIT_HIT),
        preParsing: decodeBody,
      },
      async (request, reply) => {
        if (request.validationError !== undefined) {
          request.log.warn(LOG_MESSAGE.VERIFY_BODY_VALIDATION_FAILED);
          return reply.code(HTTP_STATUS.BAD_REQUEST).send({ error: API_ERROR.BAD_BODY });
        }

        const completion = await verifyService.verify(request.body);
        request.log.info(
          {
            examGUID: request.body.examGUID,
            attempt: completion.response.attempt,
            verdict: completion.response.verdict,
            reasons: completion.response.reasons,
            deviceModel: completion.logFacts.deviceModel,
            securityLevel: completion.logFacts.securityLevel,
            proofDetail: completion.proofDetail,
            pulse: completion.pulse,
          },
          LOG_MESSAGE.VERIFY_FINISHED,
        );

        return completion.response;
      },
    );

    done();
  });
}
