import type { FastifyRequest, preParsingHookHandler } from 'fastify';
import { API_ERROR } from '../../domain/api-error.ts';
import { ERROR_MESSAGE } from '../../error-messages.ts';
import { HTTP_STATUS } from '../../http-status.ts';
import { GunzipError, gunzipPayload } from '../../utils/gunzip.ts';

/** Builds a pre-parsing hook that replaces only gzip request streams with bounded plaintext. */
export function createVerifyBodyDecoder(
  compressedBodyLimitBytes: number,
  answerMaxBytes: number,
): preParsingHookHandler {
  return (request, _reply, payload, done) => {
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

    done(null, gunzipPayload(payload, compressedBodyLimitBytes, answerMaxBytes));
  };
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
