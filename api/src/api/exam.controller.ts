import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { ExamPlatform } from '../repositories/exam.repository.ts';
import {
  EXAM_MAX_ATTEMPTS,
  TooManyOpenExamsError,
  type ExamService,
} from '../services/exam.service.ts';
import type { IpRateLimit } from '../utils/ip-rate-limit.ts';

interface IExamBody {
  customerRequestGUID: string;
  platform: ExamPlatform;
  lib: string;
}

const examBodySchema = {
  type: 'object',
  required: ['customerRequestGUID', 'platform', 'lib'],
  additionalProperties: false,
  properties: {
    // Made by the customer backend for one action, e.g. with crypto.randomUUID()
    // Fastify's built-in uuid format also allows a 'urn:uuid:' prefix; 36 is the plain GUID length
    customerRequestGUID: { type: 'string', format: 'uuid', maxLength: 36 },
    platform: { type: 'string', enum: ['android', 'ios', 'web'] },
    // Self-reported library version, for stats and update messages
    lib: { type: 'string', minLength: 1, maxLength: 64 },
  },
} as const;

/**
 * The app's first call: it brings the customer request GUID and gets back the device task for
 * its secure chip and the human task the user must do.
 */
export function registerExamController(
  app: FastifyInstance,
  examService: ExamService,
  rateLimit: IpRateLimit,
): void {
  /** Runs before the body is even read, so a flood from one IP costs almost nothing. */
  async function limitPerIp(request: FastifyRequest, reply: FastifyReply): Promise<void> {
    const result = rateLimit.take(request.ip);
    if (!result.allowed) {
      request.log.warn({ ip: request.ip }, 'exam rate limit hit');
      await reply
        .code(429)
        .header('Retry-After', String(result.retryAfterSeconds))
        .send({ error: 'too-many-requests' });
    }
  }

  app.post<{ Body: IExamBody }>(
    '/v1/exam',
    { schema: { body: examBodySchema }, onRequest: limitPerIp },
    async (request, reply) => {
      const { customerRequestGUID, platform, lib } = request.body;

      try {
        const exam = examService.createExam({ customerRequestGUID, platform, lib });
        request.log.info({ examGUID: exam.examGUID, platform, lib }, 'exam created');

        return {
          examGUID: exam.examGUID,
          deviceTask: exam.deviceTask.toString('base64url'),
          expiresAt: exam.expiresAt,
          maxAttempts: EXAM_MAX_ATTEMPTS,
          humanTask: exam.humanTask,
        };
      } catch (error) {
        if (error instanceof TooManyOpenExamsError) {
          request.log.warn('too many open exams');
          return reply.code(503).send({ error: 'too-many-open-exams' });
        }
        throw error;
      }
    },
  );
}
