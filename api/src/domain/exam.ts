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
