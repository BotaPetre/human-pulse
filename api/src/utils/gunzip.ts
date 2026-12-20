import { Transform, type Readable, type TransformCallback } from 'node:stream';
import { gunzip } from 'node:zlib';
import { API_ERROR } from '../domain/api-error.ts';
import { HTTP_STATUS } from '../http-status.ts';

const COMPRESSED_ANSWER_TOO_LARGE_MESSAGE = 'compressed answer is too large';
const UNPACKED_ANSWER_TOO_LARGE_MESSAGE = 'unpacked answer is too large';
const BROKEN_GZIP_BODY_MESSAGE = 'broken gzip body';

/** Tells the route why gzip unpacking failed without exposing zlib internals to the client. */
export class GunzipError extends Error {
  readonly statusCode: number;
  readonly publicCode: string;

  constructor(statusCode: number, publicCode: string, message: string) {
    super(message);
    this.statusCode = statusCode;
    this.publicCode = publicCode;
  }
}

/**
 * A gzip bomb is a small compressed upload that expands into huge JSON. We cap the compressed
 * input while collecting it, then make zlib enforce the separate unpacked output limit. Either
 * cap fails closed with 413, keeping memory bounded instead of trusting the client or gzip header.
 */
export function gunzipPayload(
  payload: Readable,
  maxInputLength: number,
  maxOutputLength: number,
): Readable {
  const unpacked = new BoundedGunzip(maxInputLength, maxOutputLength);
  payload.once('error', (error) => {
    unpacked.destroy(error);
  });
  payload.pipe(unpacked);

  return unpacked;
}

/**
 * Transform inserted between the compressed request stream and Fastify's JSON parser. Node calls
 * _transform for every compressed chunk and _flush once after the final chunk. Plaintext is
 * produced only after both the compressed input cap and zlib's unpacked output cap have passed.
 */
class BoundedGunzip extends Transform {
  private readonly chunks: Buffer<ArrayBufferLike>[] = [];
  private readonly maxInputLength: number;
  private readonly maxOutputLength: number;
  private inputLength = 0;
  /** Fastify compares this compressed byte count with Content-Length instead of plaintext length. */
  receivedEncodedLength = 0;

  constructor(maxInputLength: number, maxOutputLength: number) {
    super();
    this.maxInputLength = maxInputLength;
    this.maxOutputLength = maxOutputLength;
  }

  /** Node calls this for each compressed chunk; count and buffer it without producing plaintext yet. */
  override _transform(
    chunk: Buffer | string,
    _encoding: BufferEncoding,
    callback: TransformCallback,
  ): void {
    let buffer: Buffer<ArrayBufferLike>;
    if (typeof chunk === 'string') {
      buffer = Buffer.from(chunk);
    } else {
      buffer = chunk;
    }
    this.inputLength += buffer.length;
    this.receivedEncodedLength = this.inputLength;
    if (this.inputLength > this.maxInputLength) {
      callback(
        new GunzipError(
          HTTP_STATUS.PAYLOAD_TOO_LARGE,
          API_ERROR.ANSWER_TOO_LARGE,
          COMPRESSED_ANSWER_TOO_LARGE_MESSAGE,
        ),
      );
      return;
    }

    this.chunks.push(buffer);
    callback();
  }

  /** Node calls this once at EOF, so the complete compressed input can be unpacked in one bounded zlib call. */
  override _flush(callback: TransformCallback): void {
    gunzip(
      Buffer.concat(this.chunks),
      { maxOutputLength: this.maxOutputLength },
      (error, output) => {
        if (error !== null) {
          callback(gunzipPublicError(error));
          return;
        }

        this.push(output);
        callback();
      },
    );
  }
}

/** Only zlib's output-cap error means 413; malformed or hostile gzip remains a bad request. */
function gunzipPublicError(error: Error): GunzipError {
  const errorCode = (error as NodeJS.ErrnoException).code;
  if (errorCode === 'ERR_BUFFER_TOO_LARGE') {
    return new GunzipError(
      HTTP_STATUS.PAYLOAD_TOO_LARGE,
      API_ERROR.ANSWER_TOO_LARGE,
      UNPACKED_ANSWER_TOO_LARGE_MESSAGE,
    );
  }

  return new GunzipError(HTTP_STATUS.BAD_REQUEST, API_ERROR.BAD_BODY, BROKEN_GZIP_BODY_MESSAGE);
}
