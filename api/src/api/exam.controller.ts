import type { FastifyInstance } from 'fastify';
import { API_ERROR, EXAM_PLATFORM_VALUES } from '../domain.ts';
import { HTTP_STATUS } from '../http-status.ts';
import { LOG_MESSAGE } from '../log-messages.ts';
import { EXAM_MAX_ATTEMPTS, type ExamPlatform } from '../repositories/exam.repository.ts';
import { createIpRateLimitHook } from './ip-rate-limit.hook.ts';
import { TooManyOpenExamsError, type ExamService } from '../services/exam.service.ts';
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
    platform: { type: 'string', enum: EXAM_PLATFORM_VALUES },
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
  app.post<{ Body: IExamBody }>(
    '/v1/start-exam',
    {
      schema: { body: examBodySchema },
      onRequest: createIpRateLimitHook(rateLimit, LOG_MESSAGE.EXAM_RATE_LIMIT_HIT),
    },
    async (request, reply) => {
      const { customerRequestGUID, platform, lib } = request.body;

      try {
        const exam = examService.createExam({ customerRequestGUID, platform, lib });
        request.log.info({ examGUID: exam.examGUID, platform, lib }, LOG_MESSAGE.EXAM_CREATED);

        return {
          examGUID: exam.examGUID,
          deviceTask: exam.deviceTask.toString('base64url'),
          expiresAt: exam.expiresAt,
          maxAttempts: EXAM_MAX_ATTEMPTS,
          humanTask: exam.humanTask,
        };
      } catch (error) {
        if (error instanceof TooManyOpenExamsError) {
          request.log.warn(LOG_MESSAGE.TOO_MANY_OPEN_EXAMS);
          return reply
            .code(HTTP_STATUS.SERVICE_UNAVAILABLE)
            .send({ error: API_ERROR.TOO_MANY_OPEN_EXAMS });
        }
        throw error;
      }
    },
  );
}
