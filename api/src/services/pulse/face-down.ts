import {
  ANSWER_EVENT,
  PULSE_CHECK,
  PULSE_CHECK_RESULT,
  type PulseCheckResult,
} from '../../domain.ts';
import type {
  IFaceDownPulseSettings,
  IPulseCheckOutput,
  IPulseInput,
  ISensorSeries,
} from './pulse.types.ts';
import { eventTimestampMs, magnitude3, rootMeanSquare } from './pulse-utils.ts';

const MIN_FACE_DOWN_SAMPLES = 5;
const RADIANS_TO_DEGREES = 180 / Math.PI;

/** Face-down placement checks a physical pose change that a simple tilt-only replay cannot satisfy. */
export function checkFaceDown(
  input: IPulseInput,
  settings: IFaceDownPulseSettings,
): IPulseCheckOutput {
  const gravitySeries = input.sensors.gravity;
  const gyroscopeSeries = input.sensors.gyroscope;
  const promptTimestampMs = eventTimestampMs(input.events, ANSWER_EVENT.PLACE_PROMPT_SHOWN);
  if (
    gravitySeries === undefined ||
    gyroscopeSeries === undefined ||
    promptTimestampMs === undefined
  ) {
    return noData();
  }

  const angles = faceDownAngles(gravitySeries, promptTimestampMs);
  if (angles.length < MIN_FACE_DOWN_SAMPLES) {
    return noData();
  }

  const firstAngle = angles[0];
  if (firstAngle === undefined) {
    return noData();
  }

  let firstFlat: { timestampMs: number; angleDeg: number } | undefined;
  for (const angle of angles) {
    if (firstFlat === undefined && angle.angleDeg <= settings.maxFlatDeg) {
      firstFlat = angle;
    }
  }

  const stillWindow = stillWindowTimestamps(input, settings);
  const stillAngleDeg = maxAngleInWindowDeg(angles, stillWindow.startMs, stillWindow.endMs);
  if (stillAngleDeg === undefined) {
    return noData();
  }
  const stillGyroRmsDegS = gyroRmsDegS(gyroscopeSeries, stillWindow.startMs, stillWindow.endMs);
  if (stillGyroRmsDegS === undefined) {
    return noData();
  }

  let result: PulseCheckResult = PULSE_CHECK_RESULT.FAIL;
  if (
    firstAngle.angleDeg >= settings.minStartAngleDeg &&
    firstFlat !== undefined &&
    stillAngleDeg <= settings.maxFlatDeg &&
    stillGyroRmsDegS <= settings.maxStillMotion
  ) {
    result = PULSE_CHECK_RESULT.PASS;
  }

  const facts: Record<string, number> = {
    initialAngleDeg: firstAngle.angleDeg,
    stillAngleDeg,
    stillGyroRmsDegS,
  };
  if (firstFlat !== undefined) {
    facts.firstFlatAfterPromptMs = firstFlat.timestampMs - promptTimestampMs;
  }

  return { check: PULSE_CHECK.FACE_DOWN, result, facts };
}

/** Gravity direction gives a stable face-down angle even while the accelerometer carries vibration noise. */
function faceDownAngles(
  series: ISensorSeries,
  promptTimestampMs: number,
): { timestampMs: number; angleDeg: number }[] {
  const angles: { timestampMs: number; angleDeg: number }[] = [];
  for (let index = 0; index < series.timestampsMs.length; index++) {
    const timestampMs = series.timestampsMs[index];
    const x = series.x[index];
    const y = series.y[index];
    const z = series.z[index];
    if (
      timestampMs === undefined ||
      x === undefined ||
      y === undefined ||
      z === undefined ||
      timestampMs < promptTimestampMs
    ) {
      continue;
    }

    const magnitude = magnitude3(x, y, z);
    if (magnitude === 0) {
      continue;
    }

    let cosine = -z / magnitude;
    if (cosine > 1) {
      cosine = 1;
    }
    if (cosine < -1) {
      cosine = -1;
    }
    angles.push({
      timestampMs,
      angleDeg: Math.acos(cosine) * RADIANS_TO_DEGREES,
    });
  }
  angles.sort((first, second) => first.timestampMs - second.timestampMs);

  return angles;
}

/** The task is complete once the phone is flat through the post-buzz window; later pickup is irrelevant. */
function maxAngleInWindowDeg(
  angles: { timestampMs: number; angleDeg: number }[],
  startMs: number,
  endMs: number,
): number | undefined {
  let maximumAngleDeg: number | undefined;
  let sampleCount = 0;
  for (const angle of angles) {
    if (angle.timestampMs < startMs || angle.timestampMs >= endMs) {
      continue;
    }

    sampleCount++;
    if (maximumAngleDeg === undefined || angle.angleDeg > maximumAngleDeg) {
      maximumAngleDeg = angle.angleDeg;
    }
  }
  if (sampleCount < MIN_FACE_DOWN_SAMPLES) {
    return undefined;
  }

  return maximumAngleDeg;
}

/** Stillness is measured after vibration settles because pickup motion and buzz ringing are not instability. */
function stillWindowTimestamps(
  input: IPulseInput,
  settings: IFaceDownPulseSettings,
): { startMs: number; endMs: number } {
  const buzzStartedMs = eventTimestampMs(input.events, ANSWER_EVENT.BUZZ_STARTED);
  if (buzzStartedMs !== undefined) {
    const buzzDurationMs = input.humanTask.buzzPatternMs.reduce((sum, ms) => sum + ms, 0);
    const startMs = buzzStartedMs + buzzDurationMs + settings.postBuzzSettleMs;

    return { startMs, endMs: startMs + settings.stillWindowMs };
  }

  let lastTimestampMs = 0;
  const gyroscopeSeries = input.sensors.gyroscope;
  if (gyroscopeSeries !== undefined) {
    for (const timestampMs of gyroscopeSeries.timestampsMs) {
      if (timestampMs > lastTimestampMs) {
        lastTimestampMs = timestampMs;
      }
    }
  }

  return { startMs: lastTimestampMs - settings.stillWindowMs, endMs: lastTimestampMs };
}

/** Gyroscope RMS in the chosen window measures residual rotation without depending on accelerometer noise. */
function gyroRmsDegS(series: ISensorSeries, startMs: number, endMs: number): number | undefined {
  const magnitudes: number[] = [];
  for (let index = 0; index < series.timestampsMs.length; index++) {
    const timestampMs = series.timestampsMs[index];
    const x = series.x[index];
    const y = series.y[index];
    const z = series.z[index];
    if (
      timestampMs === undefined ||
      x === undefined ||
      y === undefined ||
      z === undefined ||
      timestampMs < startMs ||
      timestampMs >= endMs
    ) {
      continue;
    }

    magnitudes.push(magnitude3(x, y, z) * RADIANS_TO_DEGREES);
  }
  if (magnitudes.length < MIN_FACE_DOWN_SAMPLES) {
    return undefined;
  }

  return rootMeanSquare(magnitudes);
}

/** Missing gravity or gyroscope data earns nothing because neither turning nor stillness can be evaluated. */
function noData(): IPulseCheckOutput {
  return { check: PULSE_CHECK.FACE_DOWN, result: PULSE_CHECK_RESULT.NO_DATA, facts: {} };
}
