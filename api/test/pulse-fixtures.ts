import { TILT_DIRECTION, type TiltDirection } from '../src/domain/exam.ts';
import type { IHumanTask } from '../src/repositories/exam.repository.ts';
import type {
  IAnswerEvent,
  ISensorSeries,
  IVerifyAnswerSensors,
} from '../src/libraries/pulse/index.ts';

export type SyntheticRunKind = 'human' | 'robot';
export type SyntheticSensorName = keyof IVerifyAnswerSensors;
export type SyntheticBuzzMode = 'match' | 'invert' | 'none';

export interface ISyntheticRunOptions {
  omitSensors?: SyntheticSensorName[];
  buzzMode?: SyntheticBuzzMode;
}

export interface ISyntheticRun {
  sensors: IVerifyAnswerSensors;
  events: IAnswerEvent[];
  recordingEndMs: number;
}

interface ITiltAxis {
  coordinate: 'x' | 'y';
  sign: 1 | -1;
}

interface IRunTimings {
  tiltPromptMs: number;
  reactionMs: number;
  movementMs: number;
  placePromptMs: number;
  buzzStartedMs: number;
  recordingEndMs: number;
}

const MOTION_SENSOR_INTERVAL_MS = 20;
const ACCELEROMETER_INTERVAL_MS = 8;
const PLACEMENT_MOVEMENT_MS = 700;
const AFTER_BUZZ_RECORDING_MS = 900;
const DEGREES_TO_RADIANS = Math.PI / 180;

/** Synthetic runs give every pulse test the same physically plausible timing without using real phone recordings. */
export function createSyntheticRun(
  humanTask: IHumanTask,
  kind: SyntheticRunKind,
  options: ISyntheticRunOptions = {},
): ISyntheticRun {
  const timings = runTimings(humanTask);
  const events: IAnswerEvent[] = [
    { name: 'tiltPromptShown', timestampMs: timings.tiltPromptMs },
    { name: 'placePromptShown', timestampMs: timings.placePromptMs },
    { name: 'buzzStarted', timestampMs: timings.buzzStartedMs },
  ];
  const jitteredTimestamps = kind === 'human';
  const motionTimestamps = createTimestamps(
    timings.recordingEndMs,
    MOTION_SENSOR_INTERVAL_MS,
    jitteredTimestamps,
  );
  const accelerometerTimestamps = createTimestamps(
    timings.recordingEndMs,
    ACCELEROMETER_INTERVAL_MS,
    jitteredTimestamps,
  );
  const axis = tiltAxis(humanTask.tiltDirection);
  const sensors: IVerifyAnswerSensors = {};

  if (!sensorIsOmitted(options, 'rotationVector')) {
    sensors.rotationVector = mapSeries(motionTimestamps, (timestampMs) => {
      const angleDeg = tiltAngleDegAt(timestampMs, humanTask, timings, kind);
      const value = axis.sign * Math.sin(angleDeg * DEGREES_TO_RADIANS * 0.5);
      return vectorForAxis(axis, value, 0);
    });
  }
  if (!sensorIsOmitted(options, 'gyroscope')) {
    sensors.gyroscope = mapSeries(motionTimestamps, (timestampMs) => {
      const velocityRadS = tiltVelocityRadSAt(timestampMs, humanTask, timings, kind);
      let tremorZRadS = 0;
      if (kind === 'human') {
        tremorZRadS =
          0.00035 * Math.sin((2 * Math.PI * 9 * timestampMs) / 1000) +
          0.0002 * Math.sin((2 * Math.PI * 12 * timestampMs) / 1000);
      }

      const mainValue = axis.sign * velocityRadS;
      return vectorForAxis(axis, mainValue, tremorZRadS);
    });
  }
  if (!sensorIsOmitted(options, 'gravity')) {
    sensors.gravity = mapSeries(motionTimestamps, (timestampMs) => ({
      x: 0,
      y: 0,
      z: gravityZAt(timestampMs, timings),
    }));
  }
  if (!sensorIsOmitted(options, 'accelerometer')) {
    let buzzMode: SyntheticBuzzMode = 'none';
    if (kind === 'human') {
      buzzMode = 'match';
    }
    if (options.buzzMode !== undefined) {
      buzzMode = options.buzzMode;
    }
    sensors.accelerometer = mapSeries(accelerometerTimestamps, (timestampMs) =>
      accelerationAt(timestampMs, humanTask, timings, buzzMode, kind),
    );
  }

  return { sensors, events, recordingEndMs: timings.recordingEndMs };
}

/** App-level tests need the answer object exactly as the phone serializes it, with no shared references. */
export function syntheticAnswerBody(
  exam: { examGUID: string; humanTask: IHumanTask },
  run: ISyntheticRun,
) {
  return {
    examGUID: exam.examGUID,
    humanTask: structuredClone(exam.humanTask),
    sensors: structuredClone(run.sensors),
    events: structuredClone(run.events),
  };
}

/** A small timestamp perturbation models real sensor delivery while exact intervals model synthetic robot output. */
function createTimestamps(endMs: number, intervalMs: number, jittered: boolean): number[] {
  const timestampsMs = [0];
  let currentMs = 0;
  let index = 1;
  while (currentMs < endMs) {
    let factor = 1;
    if (jittered && index % 4 === 0) {
      factor = 1.002;
    }
    if (jittered && index % 4 === 1) {
      factor = 0.9985;
    }
    if (jittered && index % 4 === 2) {
      factor = 1.001;
    }
    if (jittered && index % 4 === 3) {
      factor = 0.999;
    }

    currentMs += intervalMs * factor;
    timestampsMs.push(currentMs);
    index++;
  }

  return timestampsMs;
}

/** Sensor arrays stay parallel because every value for one timestamp is produced in one pass. */
function mapSeries(
  timestampsMs: number[],
  valueAt: (timestampMs: number) => { x: number; y: number; z: number },
): ISensorSeries {
  const series: ISensorSeries = { timestampsMs, x: [], y: [], z: [] };
  for (const timestampMs of timestampsMs) {
    const value = valueAt(timestampMs);
    series.x.push(value.x);
    series.y.push(value.y);
    series.z.push(value.z);
  }

  return series;
}

/** Direction signs match the production axis convention, so tests exercise the real rotation math. */
function tiltAxis(direction: TiltDirection): ITiltAxis {
  if (direction === TILT_DIRECTION.FORWARD) {
    return { coordinate: 'x', sign: -1 };
  }
  if (direction === TILT_DIRECTION.BACK) {
    return { coordinate: 'x', sign: 1 };
  }
  if (direction === TILT_DIRECTION.LEFT) {
    return { coordinate: 'y', sign: -1 };
  }

  return { coordinate: 'y', sign: 1 };
}

/** Direction-dependent axes keep one helper from hiding sign mistakes in object construction. */
function vectorForAxis(axis: ITiltAxis, mainValue: number, zValue: number) {
  if (axis.coordinate === 'x') {
    return { x: mainValue, y: 0, z: zValue };
  }

  return { x: 0, y: mainValue, z: zValue };
}

/** Fixed timing keeps tests deterministic while still leaving enough held-hand time before placement. */
function runTimings(humanTask: IHumanTask): IRunTimings {
  const tiltPromptMs = 100;
  const reactionMs = 500;
  const movementMs = 700;
  const placePromptMs = tiltPromptMs + reactionMs + movementMs + humanTask.tiltHoldMs + 300;
  const buzzStartedMs = placePromptMs + 1000;
  const buzzDurationMs = humanTask.buzzPatternMs.reduce((sum, ms) => sum + ms, 0);
  const recordingEndMs = buzzStartedMs + buzzDurationMs + AFTER_BUZZ_RECORDING_MS;

  return { tiltPromptMs, reactionMs, movementMs, placePromptMs, buzzStartedMs, recordingEndMs };
}

/** Human overshoot decays after the movement, while the robot stops exactly at its smooth target. */
function tiltAngleDegAt(
  timestampMs: number,
  humanTask: IHumanTask,
  timings: IRunTimings,
  kind: SyntheticRunKind,
): number {
  const movementStartMs = timings.tiltPromptMs + timings.reactionMs;
  const movementEndMs = movementStartMs + timings.movementMs;
  if (timestampMs <= movementStartMs) {
    return 0;
  }

  const heldTargetDeg = humanTask.tiltMinDeg + 5;
  if (timestampMs >= movementEndMs) {
    if (kind === 'robot') {
      return heldTargetDeg;
    }

    return heldTargetDeg + 3 * Math.exp(-(timestampMs - movementEndMs) / 180);
  }

  const progress = (timestampMs - movementStartMs) / timings.movementMs;
  let peakTargetDeg = heldTargetDeg;
  if (kind === 'human') {
    peakTargetDeg = heldTargetDeg + 3;
  }

  return peakTargetDeg * smoothstep(progress);
}

/** Numerical differentiation keeps gyroscope samples consistent with the exact synthetic orientation curve. */
function tiltVelocityRadSAt(
  timestampMs: number,
  humanTask: IHumanTask,
  timings: IRunTimings,
  kind: SyntheticRunKind,
): number {
  const halfDeltaMs = 0.5;
  const beforeDeg = tiltAngleDegAt(timestampMs - halfDeltaMs, humanTask, timings, kind);
  const afterDeg = tiltAngleDegAt(timestampMs + halfDeltaMs, humanTask, timings, kind);
  const degreesPerSecond = ((afterDeg - beforeDeg) / (2 * halfDeltaMs)) * 1000;

  return degreesPerSecond * DEGREES_TO_RADIANS;
}

/** Gravity moves from upright to face-down after the placement prompt and then remains settled. */
function gravityZAt(timestampMs: number, timings: IRunTimings): number {
  if (timestampMs < timings.placePromptMs) {
    return 9.8;
  }

  const progress = (timestampMs - timings.placePromptMs) / PLACEMENT_MOVEMENT_MS;
  if (progress >= 1) {
    return -9.8;
  }

  return 9.8 * (1 - 2 * smoothstep(progress));
}

/** Acceleration contains either matching vibration, inverted vibration, or no vibration for controlled tests. */
function accelerationAt(
  timestampMs: number,
  humanTask: IHumanTask,
  timings: IRunTimings,
  buzzMode: SyntheticBuzzMode,
  kind: SyntheticRunKind,
) {
  let x = 0;
  const z = gravityZAt(timestampMs, timings);
  if (kind === 'human') {
    x += 0.006 * Math.sin((2 * Math.PI * 8 * timestampMs) / 1000);
  }

  if (buzzMode !== 'none' && vibrationIsActive(timestampMs, humanTask, timings, buzzMode)) {
    const sinceBuzzMs = timestampMs - timings.buzzStartedMs;
    return {
      x,
      y: 0,
      z: z + 0.8 * Math.sin((2 * Math.PI * 20 * sinceBuzzMs) / 1000),
    };
  }

  return { x, y: 0, z };
}

/** The inverted pattern gives buzz a real failing correlation instead of merely missing data. */
function vibrationIsActive(
  timestampMs: number,
  humanTask: IHumanTask,
  timings: IRunTimings,
  buzzMode: SyntheticBuzzMode,
): boolean {
  const patternEndMs =
    timings.buzzStartedMs + humanTask.buzzPatternMs.reduce((sum, ms) => sum + ms, 0);
  if (timestampMs < timings.buzzStartedMs || timestampMs >= patternEndMs) {
    return false;
  }

  let segmentStartMs = timings.buzzStartedMs;
  let expectedOn = false;
  for (let index = 0; index < humanTask.buzzPatternMs.length; index++) {
    const durationMs = humanTask.buzzPatternMs[index];
    if (durationMs === undefined) {
      continue;
    }

    const segmentEndMs = segmentStartMs + durationMs;
    if (timestampMs >= segmentStartMs && timestampMs < segmentEndMs) {
      expectedOn = index % 2 === 0;
      break;
    }
    segmentStartMs = segmentEndMs;
  }

  if (buzzMode === 'invert') {
    return !expectedOn;
  }

  return expectedOn;
}

/** Smoothstep avoids impossible acceleration jumps in both human and robot orientation movement. */
function smoothstep(progress: number): number {
  let boundedProgress = progress;
  if (boundedProgress < 0) {
    boundedProgress = 0;
  }
  if (boundedProgress > 1) {
    boundedProgress = 1;
  }

  return boundedProgress * boundedProgress * (3 - 2 * boundedProgress);
}

/** Omission is data-driven so one generator can create every missing-sensor variant. */
function sensorIsOmitted(options: ISyntheticRunOptions, sensor: SyntheticSensorName): boolean {
  if (options.omitSensors === undefined) {
    return false;
  }

  return options.omitSensors.includes(sensor);
}
