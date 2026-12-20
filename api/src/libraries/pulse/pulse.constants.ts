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
