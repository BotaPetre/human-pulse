import { API_ERROR } from '../domain.ts';
import { ERROR_MESSAGE } from '../error-messages.ts';
import { HTTP_STATUS } from '../http-status.ts';
import { LOG_MESSAGE } from '../log-messages.ts';
import type {
  FastifyError,
  FastifyInstance,
  FastifyReply,
  FastifyRequest,
  preParsingHookHandler,
} from 'fastify';
import {
  VerifyHttpError,
  type IVerifyRequest,
  type VerifyService,
} from '../services/verify.service.ts';
import { GunzipError, gunzipPayload } from '../utils/gunzip.ts';
import { createIpRateLimitHook } from './ip-rate-limit.hook.ts';
import type { IpRateLimit } from '../utils/ip-rate-limit.ts';

export interface IVerifyControllerLimits {
  compressedBodyLimitBytes: number;
  answerMaxBytes: number;
}

/** Builds the outer body schema with the deployment's unpacked answer cap in one place. */
function createVerifyBodySchema(answerMaxBytes: number) {
  return {
    type: 'object',
    required: ['examGUID', 'proof', 'answer'],
    additionalProperties: false,
    properties: {
      examGUID: { type: 'string', format: 'uuid', maxLength: 36 },
      proof: {
        type: 'object',
        required: ['certificateChain', 'signature'],
        additionalProperties: false,
        properties: {
          certificateChain: {
            type: 'array',
            minItems: 2,
            maxItems: 10,
            items: { type: 'string', minLength: 1, maxLength: 8192 },
          },
          signature: { type: 'string', minLength: 1, maxLength: 512 },
        },
      },
      answer: { type: 'string', minLength: 2, maxLength: answerMaxBytes },
    },
  } as const;
}

/** Checks the phone's device proof, signed answer bytes, and physical-task answer. */
export function registerVerifyController(
  app: FastifyInstance,
  verifyService: VerifyService,
  rateLimit: IpRateLimit,
  limits: IVerifyControllerLimits,
): void {
  app.register((scope, _options, done) => {
    scope.setErrorHandler(handleVerifyError);

    /** Replaces only a gzip request stream with its bounded plaintext stream before JSON parsing. */
    const decodeBody: preParsingHookHandler = (request, _reply, payload, done) => {
      const contentEncoding = readContentEncoding(request);
      if (contentEncoding === undefined || contentEncoding === 'identity') {
        done(null, payload);
        return;
      }
      if (contentEncoding !== 'gzip') {
        done(
          new GunzipError(
            HTTP_STATUS.BAD_REQUEST,
            API_ERROR.BAD_BODY,
            ERROR_MESSAGE.UNSUPPORTED_CONTENT_ENCODING,
          ),
        );
        return;
      }

      done(null, gunzipPayload(payload, limits.compressedBodyLimitBytes, limits.answerMaxBytes));
    };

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
          },
          LOG_MESSAGE.VERIFY_FINISHED,
        );

        return completion.response;
      },
    );

    done();
  });
}

/** HTTP content encoding tokens are case-insensitive and may arrive as repeated headers. */
function readContentEncoding(request: FastifyRequest): string | undefined {
  let header = request.headers['content-encoding'];
  if (Array.isArray(header)) {
    header = header.join(',');
  }
  if (header === undefined) {
    return undefined;
  }

  return header.trim().toLowerCase();
}

/** Converts parser, gzip and service failures into the api's small public error shape. */
function handleVerifyError(
  error: FastifyError,
  request: FastifyRequest,
  reply: FastifyReply,
): FastifyReply {
  if (error instanceof GunzipError) {
    request.log.warn({ code: error.publicCode }, LOG_MESSAGE.VERIFY_GZIP_BODY_REJECTED);
    return reply.code(error.statusCode).send({ error: error.publicCode });
  }

  if (error instanceof VerifyHttpError) {
    request.log.warn(
      { code: error.code, detail: error.detail, statusCode: error.statusCode },
      LOG_MESSAGE.VERIFY_REQUEST_REJECTED,
    );
    return reply.code(error.statusCode).send({ error: error.code });
  }

  if (error.code === 'FST_ERR_CTP_BODY_TOO_LARGE') {
    request.log.warn(LOG_MESSAGE.VERIFY_BODY_TOO_LARGE);
    return reply.code(HTTP_STATUS.PAYLOAD_TOO_LARGE).send({ error: API_ERROR.ANSWER_TOO_LARGE });
  }

  const validationError = error as FastifyError & { validation?: unknown };
  const badClientBody =
    validationError.validation !== undefined ||
    error.statusCode === HTTP_STATUS.BAD_REQUEST ||
    error.statusCode === HTTP_STATUS.UNSUPPORTED_MEDIA_TYPE;
  if (badClientBody) {
    request.log.warn(LOG_MESSAGE.VERIFY_BODY_REJECTED);
    return reply.code(HTTP_STATUS.BAD_REQUEST).send({ error: API_ERROR.BAD_BODY });
  }

  request.log.error(error, LOG_MESSAGE.VERIFY_FAILED_UNEXPECTEDLY);
  return reply
    .code(HTTP_STATUS.INTERNAL_SERVER_ERROR)
    .send({ error: API_ERROR.INTERNAL_SERVER_ERROR });
}
