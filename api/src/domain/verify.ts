export const VERDICT = {
  PASS: 'pass',
  FAIL: 'fail',
} as const;
export type Verdict = (typeof VERDICT)[keyof typeof VERDICT];

export const VERIFY_FAILURE_REASON = {
  ANSWER_MISMATCH: 'answer-mismatch',
  ANSWER_INVALID: 'answer-invalid',
  TILT_NOT_DONE: 'tilt-not-done',
  NOT_PLACED_FACE_DOWN: 'not-placed-face-down',
  MOTION_NOT_HUMAN: 'motion-not-human',
} as const;

export const ATTEMPT_REFUSAL_REASON = {
  NO_ATTEMPTS_LEFT: 'no-attempts-left',
  ATTEMPT_IN_PROGRESS: 'attempt-in-progress',
  EXAM_PASSED: 'exam-passed',
} as const;
export type AttemptRefusalReason =
  (typeof ATTEMPT_REFUSAL_REASON)[keyof typeof ATTEMPT_REFUSAL_REASON];
