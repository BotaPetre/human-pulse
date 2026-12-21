import type { FastifyError, FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { API_ERROR } from '../../domain/api-error.ts';
import { HTTP_STATUS } from '../../http-status.ts';
import { LOG_MESSAGE } from '../../log-messages.ts';
import { VerifyHttpError } from '../../services/verify.service.ts';
import { GunzipError } from '../../utils/gunzip.ts';

/** Installs the verify endpoint's public error translation inside its encapsulated route scope. */
export function registerVerifyErrorHandler(app: FastifyInstance): void {
  app.setErrorHandler(handleVerifyError);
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
