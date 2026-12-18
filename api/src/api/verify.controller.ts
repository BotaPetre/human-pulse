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

/**
 * The phone's second and final call for step 6: it proves the device, signs the answer bytes, and
 * receives only pass/fail reasons because pulse and tokens are later steps.
 */
export function registerVerifyController(
  app: FastifyInstance,
  verifyService: VerifyService,
  rateLimit: IpRateLimit,
  limits: IVerifyControllerLimits,
): void {
  app.register((scope, _options, done) => {
    scope.setErrorHandler(handleVerifyError);

    /** Runs before the body is read, so repeated verify floods stay cheap. */
    async function limitPerIp(request: FastifyRequest, reply: FastifyReply): Promise<void> {
      const result = rateLimit.take(request.ip);
      if (!result.allowed) {
        request.log.warn({ ip: request.ip }, 'verify rate limit hit');
        await reply
          .code(429)
          .header('Retry-After', String(result.retryAfterSeconds))
          .send({ error: 'too-many-requests' });
      }
    }

    /** Replaces only a gzip request stream with its bounded plaintext stream before JSON parsing. */
    const decodeBody: preParsingHookHandler = (request, _reply, payload, done) => {
      const contentEncoding = readContentEncoding(request);
      if (contentEncoding === undefined || contentEncoding === 'identity') {
        done(null, payload);
        return;
      }
      if (contentEncoding !== 'gzip') {
        done(new GunzipError(400, 'bad-body', 'unsupported content encoding'));
        return;
      }

      done(null, gunzipPayload(payload, limits.compressedBodyLimitBytes, limits.answerMaxBytes));
    };

    scope.post<{ Body: IVerifyRequest }>(
      '/v1/verify',
      {
        schema: { body: createVerifyBodySchema(limits.answerMaxBytes) },
        attachValidation: true,
        onRequest: limitPerIp,
        preParsing: decodeBody,
      },
      async (request, reply) => {
        if (request.validationError !== undefined) {
          request.log.warn('verify body validation failed');
          return reply.code(400).send({ error: 'bad-body' });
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
          'verify finished',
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
    request.log.warn({ code: error.publicCode }, 'verify gzip body rejected');
    return reply.code(error.statusCode).send({ error: error.publicCode });
  }

  if (error instanceof VerifyHttpError) {
    request.log.warn(
      { code: error.code, detail: error.detail, statusCode: error.statusCode },
      'verify request rejected',
    );
    return reply.code(error.statusCode).send({ error: error.code });
  }

  if (error.code === 'FST_ERR_CTP_BODY_TOO_LARGE') {
    request.log.warn('verify body too large');
    return reply.code(413).send({ error: 'answer-too-large' });
  }

  const validationError = error as FastifyError & { validation?: unknown };
  const badClientBody =
    validationError.validation !== undefined ||
    error.statusCode === 400 ||
    error.statusCode === 415;
  if (badClientBody) {
    request.log.warn('verify body rejected');
    return reply.code(400).send({ error: 'bad-body' });
  }

  request.log.error(error, 'verify failed unexpectedly');
  return reply.code(500).send({ error: 'internal-server-error' });
}
