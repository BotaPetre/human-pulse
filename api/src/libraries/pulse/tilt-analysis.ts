import type { IHumanTask } from '../../repositories/exam.repository.ts';
import type { ISensorSeries, ITiltPulseSettings } from './pulse.types.ts';
import {
  nearestSampleIndex,
  quaternionFromRotationVector,
  relativeRotationDegrees,
  tiltAxisComponent,
} from './rotation.ts';

export interface ITiltPoint {
  timestampMs: number;
  mainDeg: number;
}

export interface ITiltAnalysis {
  points: ITiltPoint[];
  maxTiltDeg: number;
  reactionMs: number | undefined;
  reachTimestampMs: number | undefined;
  holdPassed: boolean;
  observedHoldMs: number;
}

/** Rotation-vector conversion is shared so the tilt and gyro checks compare the same orientation path. */
export function buildTiltPoints(
  series: ISensorSeries,
  humanTask: IHumanTask,
  promptTimestampMs: number,
): ITiltPoint[] | undefined {
  const baselineIndex = nearestSampleIndex(series, promptTimestampMs);
  if (baselineIndex === undefined) {
    return undefined;
  }

  const baselineX = series.x[baselineIndex];
  const baselineY = series.y[baselineIndex];
  const baselineZ = series.z[baselineIndex];
  if (baselineX === undefined || baselineY === undefined || baselineZ === undefined) {
    return undefined;
  }
  const baseline = quaternionFromRotationVector(baselineX, baselineY, baselineZ);
  if (baseline === undefined) {
    return undefined;
  }

  const points: ITiltPoint[] = [];
  for (let index = 0; index < series.timestampsMs.length; index++) {
    const timestampMs = series.timestampsMs[index];
    const x = series.x[index];
    const y = series.y[index];
    const z = series.z[index];
    const sampleIsComplete =
      timestampMs !== undefined && x !== undefined && y !== undefined && z !== undefined;
    if (!sampleIsComplete) {
      continue;
    }

    const sampleIsAfterPrompt = timestampMs >= promptTimestampMs;
    if (!sampleIsAfterPrompt) {
      continue;
    }

    const current = quaternionFromRotationVector(x, y, z);
    if (current === undefined) {
      continue;
    }

    const rotation = relativeRotationDegrees(baseline, current);
    points.push({
      timestampMs,
      mainDeg: tiltAxisComponent(rotation[0], rotation[1], humanTask.tiltDirection),
    });
  }
  points.sort((first, second) => first.timestampMs - second.timestampMs);
  if (points.length === 0) {
    return undefined;
  }

  return points;
}

/**
 * Tilt facts are shared by the tilt and gyro checks, so one function owns reaction time,
 * maximum angle and hold coverage.
 */
export function analyzeTiltSeries(
  series: ISensorSeries,
  humanTask: IHumanTask,
  promptTimestampMs: number,
  settings: Pick<ITiltPulseSettings, 'motionStartDeg' | 'holdToleranceDeg' | 'maxHoldGapMs'>,
): ITiltAnalysis | undefined {
  const points = buildTiltPoints(series, humanTask, promptTimestampMs);
  if (points === undefined) {
    return undefined;
  }

  let maxTiltDeg = 0;
  let reactionMs: number | undefined;
  let reachTimestampMs: number | undefined;
  for (const point of points) {
    if (point.mainDeg > maxTiltDeg) {
      maxTiltDeg = point.mainDeg;
    }
    if (reactionMs === undefined && point.mainDeg >= settings.motionStartDeg) {
      reactionMs = point.timestampMs - promptTimestampMs;
    }
    if (reachTimestampMs === undefined && point.mainDeg >= humanTask.tiltMinDeg) {
      reachTimestampMs = point.timestampMs;
    }
  }

  const hold = measureHold(points, humanTask, reachTimestampMs, settings);

  return {
    points,
    maxTiltDeg,
    reactionMs,
    reachTimestampMs,
    holdPassed: hold.passed,
    observedHoldMs: hold.observedMs,
  };
}

/** Discrete sensor samples cannot prove continuous motion, so small gaps and a small dip tolerance are explicit. */
function measureHold(
  points: ITiltPoint[],
  humanTask: IHumanTask,
  reachTimestampMs: number | undefined,
  settings: Pick<ITiltPulseSettings, 'holdToleranceDeg' | 'maxHoldGapMs'>,
): { passed: boolean; observedMs: number } {
  if (reachTimestampMs === undefined) {
    return { passed: false, observedMs: 0 };
  }

  const holdEndMs = reachTimestampMs + humanTask.tiltHoldMs;
  const minimumHeldDeg = humanTask.tiltMinDeg - settings.holdToleranceDeg;
  let holdIsContinuous = true;
  let previousTimestampMs = reachTimestampMs;
  let lastTimestampMs = reachTimestampMs;
  for (const point of points) {
    const pointIsInsideHold =
      point.timestampMs >= reachTimestampMs && point.timestampMs <= holdEndMs;
    if (!pointIsInsideHold) {
      continue;
    }

    const gapIsTooLarge = point.timestampMs - previousTimestampMs > settings.maxHoldGapMs;
    if (gapIsTooLarge) {
      holdIsContinuous = false;
    }

    const tiltDropsTooFar = point.mainDeg < minimumHeldDeg;
    if (tiltDropsTooFar) {
      holdIsContinuous = false;
    }

    previousTimestampMs = point.timestampMs;
    if (point.timestampMs > lastTimestampMs) {
      lastTimestampMs = point.timestampMs;
    }
  }

  const finalGapIsTooLarge = holdEndMs - lastTimestampMs > settings.maxHoldGapMs;
  if (finalGapIsTooLarge) {
    holdIsContinuous = false;
  }

  const observedMs = lastTimestampMs - reachTimestampMs;

  return { passed: holdIsContinuous, observedMs };
}
