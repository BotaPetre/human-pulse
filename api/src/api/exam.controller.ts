import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { ExamPlatform } from '../repositories/exam.repository.ts';
import {
  EXAM_MAX_ATTEMPTS,
  TooManyOpenExamsError,
  type ExamService,
} from '../services/exam.service.ts';
import type { IpRateLimit } from '../utils/ip-rate-limit.ts';

interface IExamBody {
  requestId: string;
  platform: ExamPlatform;
  lib?: string;
}

const examBodySchema = {
  type: 'object',
  required: ['requestId', 'platform'],
  additionalProperties: false,
  properties: {
    // Made by the customer backend: random, at least 128 bits
    requestId: { type: 'string', pattern: '^[A-Za-z0-9_-]{16,128}$' },
    platform: { type: 'string', enum: ['android', 'ios', 'web'] },
    // Self-reported library version, for stats only
    lib: { type: 'string', minLength: 1, maxLength: 64 },
  },
} as const;

/**
 * The app's first call: it brings the customer's request ID and gets back the challenge for its
 * chip key and the task the user must do.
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
      const { requestId, platform, lib } = request.body;

      try {
        const exam = examService.createExam({ requestId, platform, lib });
        request.log.info({ examId: exam.examId, platform, lib }, 'exam created');

        return {
          examId: exam.examId,
          challenge: exam.challenge.toString('base64url'),
          expiresAt: exam.expiresAt,
          maxAttempts: EXAM_MAX_ATTEMPTS,
          task: exam.task,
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
