import {
  ANSWER_EVENT,
  PULSE_CHECK,
  PULSE_CHECK_RESULT,
  type PulseCheckResult,
} from './pulse.constants.ts';
import type {
  IFaceDownPulseSettings,
  IPulseCheckOutput,
  IPulseInput,
  ISensorSeries,
} from './pulse.types.ts';
import { eventTimestampMs, magnitude3, rootMeanSquare } from './pulse-utils.ts';
import { buildTiltPoints } from './tilt-analysis.ts';

const MIN_FACE_DOWN_SAMPLES = 5;
const SUSTAINED_FLAT_SAMPLE_COUNT = 3;
const MIN_WINDOW_COVERAGE_RATIO = 0.7;
const RADIANS_TO_DEGREES = 180 / Math.PI;

interface IAnglePoint {
  timestampMs: number;
  angleDeg: number;
}

/** Face-down placement checks a physical pose change that a simple tilt-only replay cannot satisfy. */
export function checkFaceDown(
  input: IPulseInput,
  settings: IFaceDownPulseSettings,
): IPulseCheckOutput {
  const gravitySeries = input.sensors.gravity;
  const gyroscopeSeries = input.sensors.gyroscope;
  const tiltPromptMs = eventTimestampMs(input.events, ANSWER_EVENT.TILT_PROMPT_SHOWN);
  const placePromptMs = eventTimestampMs(input.events, ANSWER_EVENT.PLACE_PROMPT_SHOWN);
  const buzzStartedMs = eventTimestampMs(input.events, ANSWER_EVENT.BUZZ_STARTED);
  if (
    gravitySeries === undefined ||
    gyroscopeSeries === undefined ||
    placePromptMs === undefined ||
    buzzStartedMs === undefined
  ) {
    return noData();
  }

  // Scan the whole recording because a real user may anticipate the placement prompt.
  const angles = faceDownAngles(gravitySeries);
  if (angles.length < MIN_FACE_DOWN_SAMPLES) {
    return noData();
  }

  const firstAngle = angles[0];
  if (firstAngle === undefined) {
    return noData();
  }

  // Placement may begin early, but never before the tilt could first be completed.
  const tiltDoneMs = findTiltDoneMs(input, tiltPromptMs);
  const placementWindowStartMs = placementWindowStart(
    tiltDoneMs,
    placePromptMs,
    settings.earlyGraceMs,
  );

  // A few consecutive flat samples reject one noisy gravity value as placement evidence.
  const placementFlat = firstSustainedFlatInWindow(
    angles,
    settings.maxFlatDeg,
    placementWindowStartMs,
    buzzStartedMs,
  );
  let maxUprightAngleDeg: number | undefined;
  if (placementFlat !== undefined) {
    maxUprightAngleDeg = maxAngleBefore(angles, placementFlat);
  }

  // Once flat, the phone must remain flat through vibration and the settled stillness window.
  const stillWindow = stillWindowTimestamps(input, buzzStartedMs, settings);
  const stillAngleDeg = maxAngleInWindowDeg(angles, stillWindow.startMs, stillWindow.endMs);
  if (stillAngleDeg === undefined) {
    return noData();
  }
  const stillGyroRmsDegS = gyroRmsDegS(gyroscopeSeries, stillWindow.startMs, stillWindow.endMs);
  if (stillGyroRmsDegS === undefined) {
    return noData();
  }
  let placementMaxAngleDeg: number | undefined;
  if (placementFlat !== undefined) {
    placementMaxAngleDeg = maxAngleThrough(angles, placementFlat, stillWindow.endMs);
  }

  const startsNonFlat =
    maxUprightAngleDeg !== undefined && maxUprightAngleDeg >= settings.minStartAngleDeg;
  const becameFlatInPlacementWindow = placementFlat !== undefined;
  const staysFlatThroughBuzz =
    placementMaxAngleDeg !== undefined && placementMaxAngleDeg < settings.minStartAngleDeg;
  const staysFlat = stillAngleDeg <= settings.maxFlatDeg;
  const remainsStill = stillGyroRmsDegS <= settings.maxStillMotion;
  const placementCompleted =
    startsNonFlat &&
    becameFlatInPlacementWindow &&
    staysFlatThroughBuzz &&
    staysFlat &&
    remainsStill;

  let result: PulseCheckResult = PULSE_CHECK_RESULT.FAIL;
  if (placementCompleted) {
    result = PULSE_CHECK_RESULT.PASS;
  }

  // Keep only aggregate placement facts for internal diagnosis, never sensor series.
  const facts: Record<string, number> = {
    initialAngleDeg: firstAngle.angleDeg,
    stillAngleDeg,
    stillGyroRmsDegS,
  };
  if (maxUprightAngleDeg !== undefined) {
    facts.maxUprightAngleDeg = maxUprightAngleDeg;
  }
  if (placementFlat !== undefined) {
    facts.firstFlatRelativeToPromptMs = placementFlat.timestampMs - placePromptMs;
  }
  if (placementMaxAngleDeg !== undefined) {
    facts.placementMaxAngleDeg = placementMaxAngleDeg;
  }

  return { check: PULSE_CHECK.FACE_DOWN, result, facts };
}

/** Gravity direction gives a stable face-down angle even while the accelerometer carries vibration noise. */
function faceDownAngles(series: ISensorSeries): IAnglePoint[] {
  const angles: IAnglePoint[] = [];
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

/** Rotation evidence gives the earliest honest placement time without making face-down depend on tilt success. */
function findTiltDoneMs(input: IPulseInput, tiltPromptMs: number | undefined): number | undefined {
  const rotationSeries = input.sensors.rotationVector;
  if (rotationSeries === undefined || tiltPromptMs === undefined) {
    return undefined;
  }

  const points = buildTiltPoints(rotationSeries, input.humanTask, tiltPromptMs);
  if (points === undefined) {
    return undefined;
  }

  for (const point of points) {
    if (point.mainDeg >= input.humanTask.tiltMinDeg) {
      return point.timestampMs + input.humanTask.tiltHoldMs;
    }
  }

  return undefined;
}

/** Early anticipation is allowed, but the later of prompt grace and tilt completion wins. */
function placementWindowStart(
  tiltDoneMs: number | undefined,
  placePromptMs: number,
  earlyGraceMs: number,
): number {
  const earliestByPromptMs = placePromptMs - earlyGraceMs;
  if (tiltDoneMs === undefined) {
    return earliestByPromptMs;
  }

  return Math.max(tiltDoneMs, earliestByPromptMs);
}

/** Flat episodes are entered inside the placement window, so initial table time does not count. */
function firstSustainedFlatInWindow(
  angles: IAnglePoint[],
  maxFlatDeg: number,
  startMs: number,
  endMs: number,
): IAnglePoint | undefined {
  for (let index = 0; index <= angles.length - SUSTAINED_FLAT_SAMPLE_COUNT; index++) {
    const first = angles[index];
    if (first === undefined) {
      continue;
    }

    let sustainedFlat = true;
    for (let offset = 0; offset < SUSTAINED_FLAT_SAMPLE_COUNT; offset++) {
      const sample = angles[index + offset];
      if (sample === undefined || sample.angleDeg > maxFlatDeg) {
        sustainedFlat = false;
      }
    }
    if (!sustainedFlat) {
      continue;
    }

    const previous = angles[index - 1];
    const episodeStartsHere = previous === undefined || previous.angleDeg > maxFlatDeg;
    const episodeStartsInsideWindow = first.timestampMs >= startMs && first.timestampMs <= endMs;
    if (episodeStartsHere && episodeStartsInsideWindow) {
      return first;
    }
  }

  return undefined;
}

/** Non-flat evidence before placement separates a real transition from a phone flat from the start. */
function maxAngleBefore(angles: IAnglePoint[], placementFlat: IAnglePoint): number | undefined {
  let maximumAngleDeg: number | undefined;
  for (const angle of angles) {
    if (angle.timestampMs >= placementFlat.timestampMs) {
      continue;
    }

    if (maximumAngleDeg === undefined || angle.angleDeg > maximumAngleDeg) {
      maximumAngleDeg = angle.angleDeg;
    }
  }

  return maximumAngleDeg;
}

/** Crossing back into the non-flat band proves a pickup while allowing small flat-surface noise. */
function maxAngleThrough(
  angles: IAnglePoint[],
  placementFlat: IAnglePoint,
  endMs: number,
): number | undefined {
  let maximumAngleDeg: number | undefined;
  for (const angle of angles) {
    const angleIsAfterPlacement = angle.timestampMs >= placementFlat.timestampMs;
    const angleIsBeforeStillnessEnd = angle.timestampMs < endMs;
    if (!angleIsAfterPlacement || !angleIsBeforeStillnessEnd) {
      continue;
    }

    if (maximumAngleDeg === undefined || angle.angleDeg > maximumAngleDeg) {
      maximumAngleDeg = angle.angleDeg;
    }
  }

  return maximumAngleDeg;
}

/** The task is complete once the phone is flat through the post-buzz window; later pickup is irrelevant. */
function maxAngleInWindowDeg(
  angles: IAnglePoint[],
  startMs: number,
  endMs: number,
): number | undefined {
  let maximumAngleDeg: number | undefined;
  const windowTimestampsMs: number[] = [];
  for (const angle of angles) {
    const angleIsInsideWindow = angle.timestampMs >= startMs && angle.timestampMs < endMs;
    if (!angleIsInsideWindow) {
      continue;
    }

    windowTimestampsMs.push(angle.timestampMs);
    if (maximumAngleDeg === undefined || angle.angleDeg > maximumAngleDeg) {
      maximumAngleDeg = angle.angleDeg;
    }
  }

  const windowHasEnoughEvidence = windowEvidenceIsSufficient(windowTimestampsMs, startMs, endMs);
  if (!windowHasEnoughEvidence) {
    return undefined;
  }

  return maximumAngleDeg;
}

/** Stillness starts only after vibration settles because buzz ringing is not placement instability. */
function stillWindowTimestamps(
  input: IPulseInput,
  buzzStartedMs: number,
  settings: IFaceDownPulseSettings,
): { startMs: number; endMs: number } {
  const buzzDurationMs = input.humanTask.buzzPatternMs.reduce((sum, ms) => sum + ms, 0);
  const startMs = buzzStartedMs + buzzDurationMs + settings.postBuzzSettleMs;

  return { startMs, endMs: startMs + settings.stillWindowMs };
}

/** Gyroscope RMS in the chosen window measures residual rotation without depending on accelerometer noise. */
function gyroRmsDegS(series: ISensorSeries, startMs: number, endMs: number): number | undefined {
  const magnitudes: number[] = [];
  const windowTimestampsMs: number[] = [];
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

    const sampleIsInsideWindow = timestampMs >= startMs && timestampMs < endMs;
    if (!sampleIsInsideWindow) {
      continue;
    }

    windowTimestampsMs.push(timestampMs);
    magnitudes.push(magnitude3(x, y, z) * RADIANS_TO_DEGREES);
  }

  const windowHasEnoughEvidence = windowEvidenceIsSufficient(windowTimestampsMs, startMs, endMs);
  if (!windowHasEnoughEvidence) {
    return undefined;
  }

  return rootMeanSquare(magnitudes);
}

/** A few clustered samples must not represent the whole stillness window. */
function windowEvidenceIsSufficient(
  timestampsMs: number[],
  startMs: number,
  endMs: number,
): boolean {
  if (timestampsMs.length < MIN_FACE_DOWN_SAMPLES) {
    return false;
  }

  const sortedTimestampsMs = [...timestampsMs].sort((first, second) => first - second);
  const firstTimestampMs = sortedTimestampsMs[0];
  const lastTimestampMs = sortedTimestampsMs[sortedTimestampsMs.length - 1];
  if (firstTimestampMs === undefined || lastTimestampMs === undefined) {
    return false;
  }

  const coveredMs = lastTimestampMs - firstTimestampMs;
  const requestedMs = endMs - startMs;
  const coverageRatio = coveredMs / requestedMs;

  return coverageRatio >= MIN_WINDOW_COVERAGE_RATIO;
}

/** Missing gravity, gyroscope, prompt, or buzz data earns nothing because placement cannot be evaluated. */
function noData(): IPulseCheckOutput {
  return { check: PULSE_CHECK.FACE_DOWN, result: PULSE_CHECK_RESULT.NO_DATA, facts: {} };
}
