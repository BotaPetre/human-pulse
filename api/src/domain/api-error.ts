import { ATTEMPT_REFUSAL_REASON } from './verify.ts';

export const API_ERROR = {
  BAD_BODY: 'bad-body',
  BAD_ANSWER: 'bad-answer',
  EXAM_NOT_FOUND: 'exam-not-found',
  NO_ATTEMPTS_LEFT: ATTEMPT_REFUSAL_REASON.NO_ATTEMPTS_LEFT,
  ATTEMPT_IN_PROGRESS: ATTEMPT_REFUSAL_REASON.ATTEMPT_IN_PROGRESS,
  EXAM_PASSED: ATTEMPT_REFUSAL_REASON.EXAM_PASSED,
  PLATFORM_NOT_SUPPORTED: 'platform-not-supported',
  DEVICE_PROOF_UNAVAILABLE: 'device-proof-unavailable',
  ANSWER_TOO_LARGE: 'answer-too-large',
  TOO_MANY_REQUESTS: 'too-many-requests',
  TOO_MANY_OPEN_EXAMS: 'too-many-open-exams',
  INTERNAL_SERVER_ERROR: 'internal-server-error',
} as const;
