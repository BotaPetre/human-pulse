import {
  ANSWER_EVENT,
  PULSE_CHECK,
  PULSE_CHECK_RESULT,
  type PulseCheckResult,
} from '../../domain.ts';
import type {
  IGyroAgreesWithTiltPulseSettings,
  IPulseCheckOutput,
  IPulseInput,
  ISensorSeries,
} from './pulse.types.ts';
import { eventTimestampMs } from './pulse-utils.ts';
import { tiltAxisComponent } from './rotation.ts';
import { buildTiltPoints } from './tilt-analysis.ts';

const MIN_AGREEMENT_SAMPLES = 5;
const RADIANS_TO_DEGREES = 180 / Math.PI;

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

  const points = buildTiltPoints(rotationSeries, input.humanTask, promptTimestampMs);
  if (points === undefined || points.length < MIN_AGREEMENT_SAMPLES) {
    return noData();
  }

  let reachTimestampMs: number | undefined;
  let peakTimestampMs = points[0]?.timestampMs;
  let peakTiltDeg = 0;
  for (const point of points) {
    if (reachTimestampMs === undefined && point.mainDeg >= input.humanTask.tiltMinDeg) {
      reachTimestampMs = point.timestampMs;
    }
    if (point.mainDeg > peakTiltDeg) {
      peakTiltDeg = point.mainDeg;
      peakTimestampMs = point.timestampMs;
    }
  }

  let endTimestampMs = peakTimestampMs;
  if (reachTimestampMs !== undefined) {
    endTimestampMs = reachTimestampMs;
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

  const differenceDeg = Math.abs(Math.abs(gyroChangeDeg) - Math.abs(orientationChangeDeg));
  let result: PulseCheckResult = PULSE_CHECK_RESULT.FAIL;
  if (reachTimestampMs !== undefined && differenceDeg <= settings.maxDifferenceDeg) {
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
    if (timestampMs === undefined || x === undefined || y === undefined) {
      continue;
    }
    if (timestampMs < startTimestampMs || timestampMs > endTimestampMs) {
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
    integratedRadians += ((previous.component + current.component) / 2) * intervalSeconds;
  }

  return integratedRadians * RADIANS_TO_DEGREES;
}

/** Missing gyroscope or orientation data earns nothing because agreement cannot be evaluated. */
function noData(): IPulseCheckOutput {
  return {
    check: PULSE_CHECK.GYRO_AGREES_WITH_TILT,
    result: PULSE_CHECK_RESULT.NO_DATA,
    facts: {},
  };
}
