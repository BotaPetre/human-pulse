import { EXAM_PLATFORM_VALUES } from '../../domain/exam.ts';
import type { ExamPlatform } from '../../repositories/exam.repository.ts';

export interface IExamBody {
  customerRequestGUID: string;
  platform: ExamPlatform;
  lib: string;
}

export const examBodySchema = {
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
