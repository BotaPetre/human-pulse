import { Transform, type Readable, type TransformCallback } from 'node:stream';
import { gunzip } from 'node:zlib';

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
 * Gzip can turn a small upload into very large JSON, so decompression happens behind both the
 * normal compressed body cap and this explicit unpacked cap.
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
 * Buffers only the already body-limited compressed bytes, then lets zlib enforce maxOutputLength
 * instead of trusting the client or gzip header.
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

  /** Compressed input is capped here because replacing the request stream hides it from Fastify. */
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
      callback(new GunzipError(413, 'answer-too-large', 'compressed answer is too large'));
      return;
    }

    this.chunks.push(buffer);
    callback();
  }

  /** zlib sees the whole compressed body once and reports either broken gzip or an unpacked cap hit. */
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
    return new GunzipError(413, 'answer-too-large', 'unpacked answer is too large');
  }

  return new GunzipError(400, 'bad-body', 'broken gzip body');
}
