export const EXAM_PLATFORM = {
  ANDROID: 'android',
  IOS: 'ios',
  WEB: 'web',
} as const;
export type ExamPlatform = (typeof EXAM_PLATFORM)[keyof typeof EXAM_PLATFORM];
export const EXAM_PLATFORM_VALUES = Object.values(EXAM_PLATFORM);

export const TILT_DIRECTION = {
  LEFT: 'left',
  RIGHT: 'right',
  FORWARD: 'forward',
  BACK: 'back',
} as const;
export type TiltDirection = (typeof TILT_DIRECTION)[keyof typeof TILT_DIRECTION];
export const TILT_DIRECTION_VALUES = Object.values(TILT_DIRECTION);

export const PLACEMENT_ORIENTATION = {
  FACE_DOWN: 'faceDown',
} as const;
export type PlacementOrientation =
  (typeof PLACEMENT_ORIENTATION)[keyof typeof PLACEMENT_ORIENTATION];

export const DEVICE_SECURITY_LEVEL = {
  SOFTWARE: 'SOFTWARE',
  TRUSTED_ENVIRONMENT: 'TRUSTED_ENVIRONMENT',
  STRONG_BOX: 'STRONG_BOX',
} as const;
export type DeviceSecurityLevel =
  (typeof DEVICE_SECURITY_LEVEL)[keyof typeof DEVICE_SECURITY_LEVEL];

export const VERIFIED_BOOT_STATE = {
  VERIFIED: 'VERIFIED',
  SELF_SIGNED: 'SELF_SIGNED',
  UNVERIFIED: 'UNVERIFIED',
  FAILED: 'FAILED',
} as const;
export type VerifiedBootState = (typeof VERIFIED_BOOT_STATE)[keyof typeof VERIFIED_BOOT_STATE];

export const VERDICT = {
  PASS: 'pass',
  FAIL: 'fail',
} as const;
export type Verdict = (typeof VERDICT)[keyof typeof VERDICT];

export const PROOF_STATUS = {
  PASS: 'pass',
  FAIL: 'fail',
  UNAVAILABLE: 'unavailable',
} as const;
export type ProofStatus = (typeof PROOF_STATUS)[keyof typeof PROOF_STATUS];

export const PROOF_FAILURE_REASON = {
  CHIP_PROOF_REJECTED: 'chip-proof-rejected',
  APP_NOT_OURS: 'app-not-ours',
  DEVICE_NOT_TRUSTED: 'device-not-trusted',
  SIGNATURE_INVALID: 'signature-invalid',
} as const;
export type ProofFailureReason = (typeof PROOF_FAILURE_REASON)[keyof typeof PROOF_FAILURE_REASON];

export const VERIFY_FAILURE_REASON = {
  ANSWER_MISMATCH: 'answer-mismatch',
  ANSWER_INVALID: 'answer-invalid',
  TILT_NOT_DONE: 'tilt-not-done',
  NOT_PLACED_FACE_DOWN: 'not-placed-face-down',
  MOTION_NOT_HUMAN: 'motion-not-human',
} as const;

export const PULSE_MODE = {
  SHADOW: 'shadow',
  ENFORCE: 'enforce',
} as const;
export type PulseMode = (typeof PULSE_MODE)[keyof typeof PULSE_MODE];
export const PULSE_MODE_VALUES = Object.values(PULSE_MODE);

export const PULSE_CHECK = {
  TILT: 'tilt',
  GYRO_AGREES_WITH_TILT: 'gyroAgreesWithTilt',
  FACE_DOWN: 'faceDown',
  BUZZ: 'buzz',
  TREMOR: 'tremor',
  SAMPLE_TIMING: 'sampleTiming',
} as const;
export type PulseCheckName = (typeof PULSE_CHECK)[keyof typeof PULSE_CHECK];
export const PULSE_CHECK_VALUES = Object.values(PULSE_CHECK);

export const PULSE_CHECK_RESULT = {
  PASS: 'pass',
  FAIL: 'fail',
  NO_DATA: 'no-data',
} as const;
export type PulseCheckResult = (typeof PULSE_CHECK_RESULT)[keyof typeof PULSE_CHECK_RESULT];

export const ANSWER_EVENT = {
  TILT_PROMPT_SHOWN: 'tiltPromptShown',
  PLACE_PROMPT_SHOWN: 'placePromptShown',
  BUZZ_STARTED: 'buzzStarted',
} as const;

export const ATTEMPT_REFUSAL_REASON = {
  NO_ATTEMPTS_LEFT: 'no-attempts-left',
  ATTEMPT_IN_PROGRESS: 'attempt-in-progress',
  EXAM_PASSED: 'exam-passed',
} as const;
export type AttemptRefusalReason =
  (typeof ATTEMPT_REFUSAL_REASON)[keyof typeof ATTEMPT_REFUSAL_REASON];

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
