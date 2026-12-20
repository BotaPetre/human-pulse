import {
  ANSWER_EVENT,
  PULSE_CHECK,
  PULSE_CHECK_RESULT,
  type PulseCheckResult,
} from './pulse.constants.ts';
import type {
  IGyroAgreesWithTiltPulseSettings,
  IPulseCheckOutput,
  IPulseInput,
  ISensorSeries,
} from './pulse.types.ts';
import { eventTimestampMs } from './pulse-utils.ts';
import { tiltAxisComponent } from './rotation.ts';
import { buildTiltPoints, type ITiltPoint } from './tilt-analysis.ts';

const MIN_AGREEMENT_SAMPLES = 5;
const RADIANS_TO_DEGREES = 180 / Math.PI;

interface ITiltEndpoint {
  reachTimestampMs: number | undefined;
  peakTimestampMs: number | undefined;
  peakTiltDeg: number;
}

/** Independent gyroscope integration makes a fabricated orientation curve harder to invent consistently. */
export function checkGyroAgreesWithTilt(
  input: IPulseInput,
  settings: IGyroAgreesWithTiltPulseSettings,
): IPulseCheckOutput {
  const rotationSeries = input.sensors.rotationVector;
  const gyroscopeSeries = input.sensors.gyroscope;
  const promptTimestampMs = eventTimestampMs(input.events, ANSWER_EVENT.TILT_PROMPT_SHOWN);
  if (
    rotationSeries === undefined ||
    gyroscopeSeries === undefined ||
    promptTimestampMs === undefined
  ) {
    return noData();
  }

  // Reuse the rotation-vector tilt path so both sensors are compared in the same angular units.
  const points = buildTiltPoints(rotationSeries, input.humanTask, promptTimestampMs);
  if (points === undefined || points.length < MIN_AGREEMENT_SAMPLES) {
    return noData();
  }

  // Measure agreement only until the requested tilt is first completed.
  const endpoint = findTiltEndpoint(points, input.humanTask.tiltMinDeg);
  let endTimestampMs = endpoint.peakTimestampMs;
  if (endpoint.reachTimestampMs !== undefined) {
    endTimestampMs = endpoint.reachTimestampMs;
  }
  if (endTimestampMs === undefined) {
    return noData();
  }

  const gyroChangeDeg = integrateGyroscopeDeg(
    gyroscopeSeries,
    input,
    promptTimestampMs,
    endTimestampMs,
  );
  if (gyroChangeDeg === undefined) {
    return noData();
  }

  let orientationChangeDeg = 0;
  for (const point of points) {
    if (point.timestampMs <= endTimestampMs && point.mainDeg > orientationChangeDeg) {
      orientationChangeDeg = point.mainDeg;
    }
  }

  // Signs matter: rotation in the opposite direction is disagreement, not equal magnitude.
  const differenceDeg = Math.abs(gyroChangeDeg - orientationChangeDeg);
  const tiltWasCompleted = endpoint.reachTimestampMs !== undefined;
  const sensorsAgree = differenceDeg <= settings.maxDifferenceDeg;

  let result: PulseCheckResult = PULSE_CHECK_RESULT.FAIL;
  if (tiltWasCompleted && sensorsAgree) {
    result = PULSE_CHECK_RESULT.PASS;
  }

  return {
    check: PULSE_CHECK.GYRO_AGREES_WITH_TILT,
    result,
    facts: {
      orientationChangeDeg,
      gyroChangeDeg,
      differenceDeg,
    },
  };
}

/** The peak endpoint preserves useful failure facts even when the requested tilt was never reached. */
function findTiltEndpoint(points: ITiltPoint[], tiltMinDeg: number): ITiltEndpoint {
  let reachTimestampMs: number | undefined;
  let peakTimestampMs: number | undefined;
  let peakTiltDeg = 0;
  for (const point of points) {
    const firstCompletedTilt = reachTimestampMs === undefined && point.mainDeg >= tiltMinDeg;
    if (firstCompletedTilt) {
      reachTimestampMs = point.timestampMs;
    }

    const newPeakTilt = point.mainDeg > peakTiltDeg;
    if (newPeakTilt) {
      peakTiltDeg = point.mainDeg;
      peakTimestampMs = point.timestampMs;
    }
  }

  return { reachTimestampMs, peakTimestampMs, peakTiltDeg };
}

/** Trapezoidal integration smooths one-sample noise better than treating each gyro reading as a rectangle. */
function integrateGyroscopeDeg(
  series: ISensorSeries,
  input: IPulseInput,
  startTimestampMs: number,
  endTimestampMs: number,
): number | undefined {
  const samples: { timestampMs: number; component: number }[] = [];
  for (let index = 0; index < series.timestampsMs.length; index++) {
    const timestampMs = series.timestampsMs[index];
    const x = series.x[index];
    const y = series.y[index];
    const sampleIsComplete = timestampMs !== undefined && x !== undefined && y !== undefined;
    if (!sampleIsComplete) {
      continue;
    }

    const sampleIsInsideWindow = timestampMs >= startTimestampMs && timestampMs <= endTimestampMs;
    if (!sampleIsInsideWindow) {
      continue;
    }

    samples.push({
      timestampMs,
      component: tiltAxisComponent(x, y, input.humanTask.tiltDirection),
    });
  }
  samples.sort((first, second) => first.timestampMs - second.timestampMs);
  if (samples.length < MIN_AGREEMENT_SAMPLES) {
    return undefined;
  }

  let integratedRadians = 0;
  for (let index = 1; index < samples.length; index++) {
    const current = samples[index];
    const previous = samples[index - 1];
    if (current === undefined || previous === undefined) {
      continue;
    }

    const intervalSeconds = (current.timestampMs - previous.timestampMs) / 1000;
    const averageComponentRadS = (previous.component + current.component) / 2;
    integratedRadians += averageComponentRadS * intervalSeconds;
  }

  // The sign follows the requested tilt direction; the caller compares it with orientation change.
  const integratedDegrees = integratedRadians * RADIANS_TO_DEGREES;

  return integratedDegrees;
}

/** Missing gyroscope or orientation data earns nothing because agreement cannot be evaluated. */
function noData(): IPulseCheckOutput {
  return {
    check: PULSE_CHECK.GYRO_AGREES_WITH_TILT,
    result: PULSE_CHECK_RESULT.NO_DATA,
    facts: {},
  };
}
