export const LOG_MESSAGE = {
  SHUTTING_DOWN: 'shutting down',
  EXAM_CREATED: 'exam created',
  TOO_MANY_OPEN_EXAMS: 'too many open exams',
  EXAM_RATE_LIMIT_HIT: 'exam rate limit hit',
  VERIFY_RATE_LIMIT_HIT: 'verify rate limit hit',
  VERIFY_FINISHED: 'verify finished',
  VERIFY_BODY_VALIDATION_FAILED: 'verify body validation failed',
  VERIFY_GZIP_BODY_REJECTED: 'verify gzip body rejected',
  VERIFY_REQUEST_REJECTED: 'verify request rejected',
  VERIFY_BODY_TOO_LARGE: 'verify body too large',
  VERIFY_BODY_REJECTED: 'verify body rejected',
  VERIFY_FAILED_UNEXPECTEDLY: 'verify failed unexpectedly',
} as const;
