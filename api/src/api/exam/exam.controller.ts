import type { FastifyInstance } from 'fastify';
import { API_ERROR } from '../../domain/api-error.ts';
import { HTTP_STATUS } from '../../http-status.ts';
import { LOG_MESSAGE } from '../../log-messages.ts';
import { EXAM_MAX_ATTEMPTS } from '../../repositories/exam.repository.ts';
import { createIpRateLimitHook } from '../hooks/ip-rate-limit.hook.ts';
import { TooManyOpenExamsError, type ExamService } from '../../services/exam.service.ts';
import type { IpRateLimit } from '../../utils/ip-rate-limit.ts';
import { examBodySchema, type IExamBody } from './exam.schema.ts';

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
