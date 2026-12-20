import {
  ANSWER_EVENT,
  PULSE_CHECK,
  PULSE_CHECK_RESULT,
  type PulseCheckResult,
} from './pulse.constants.ts';
import type {
  IBuzzPulseSettings,
  IPulseCheckOutput,
  IPulseInput,
  ISensorSeries,
} from './pulse.types.ts';
import { correlation, eventTimestampMs, magnitude3 } from './pulse-utils.ts';

const MIN_BUZZ_ENERGY_SAMPLES = 5;

interface IEnergySample {
  timestampMs: number;
  energy: number;
}

interface IPatternSegment {
  on: boolean;
  startMs: number;
  endMs: number;
}

/** Vibration leaves a physical trace in acceleration, so the randomized pattern binds motion to this exam. */
export function checkBuzz(input: IPulseInput, settings: IBuzzPulseSettings): IPulseCheckOutput {
  const series = input.sensors.accelerometer;
  const buzzStartedMs = eventTimestampMs(input.events, ANSWER_EVENT.BUZZ_STARTED);
  if (series === undefined || buzzStartedMs === undefined) {
    return noData();
  }

  // Differentiate acceleration so slow pose changes do not hide short vibration disturbances.
  const energy = accelerationChangeEnergy(series);
  const segments = patternSegments(input.humanTask.buzzPatternMs, buzzStartedMs);
  const patternEndMs =
    buzzStartedMs + input.humanTask.buzzPatternMs.reduce((sum, ms) => sum + ms, 0);
  const windowStartMs = buzzStartedMs - settings.leadMs;
  const windowEndMs = patternEndMs + settings.afterMs;
  const windowEnergy: IEnergySample[] = [];
  for (const sample of energy) {
    const sampleIsInsideBuzzWindow =
      sample.timestampMs >= windowStartMs && sample.timestampMs <= windowEndMs;
    if (sampleIsInsideBuzzWindow) {
      windowEnergy.push(sample);
    }
  }
  if (windowEnergy.length < MIN_BUZZ_ENERGY_SAMPLES) {
    return noData();
  }

  // A constant stream is real evidence against vibration; it is not merely missing data.
  const measuredValues = windowEnergy.map((sample) => sample.energy);
  const measuredSignalVaries = valuesVary(measuredValues);
  if (!measuredSignalVaries) {
    return flatSignalFailure(windowEnergy.length);
  }

  // Phone vibration reaches the sensor after a small delay, so compare several bounded lags.
  let bestCorrelation: number | undefined;
  let bestLagMs = 0;
  for (let lagMs = 0; lagMs <= settings.maxLagMs; lagMs += settings.lagStepMs) {
    const expected: number[] = [];
    const measured: number[] = [];
    for (const sample of windowEnergy) {
      expected.push(patternIsOn(segments, sample.timestampMs, lagMs));
      measured.push(sample.energy);
    }

    const match = correlation(expected, measured);
    const matchIsBest =
      match !== undefined && (bestCorrelation === undefined || match > bestCorrelation);
    if (matchIsBest) {
      bestCorrelation = match;
      bestLagMs = lagMs;
    }
  }
  if (bestCorrelation === undefined) {
    return noData();
  }

  const patternWasDetected = bestCorrelation >= settings.minCorrelation;
  let result: PulseCheckResult = PULSE_CHECK_RESULT.FAIL;
  if (patternWasDetected) {
    result = PULSE_CHECK_RESULT.PASS;
  }

  return {
    check: PULSE_CHECK.BUZZ,
    result,
    facts: {
      correlation: bestCorrelation,
      lagMs: bestLagMs,
      energySamples: windowEnergy.length,
    },
  };
}

/** Per-sample acceleration change acts as a high-pass signal and removes the slow phone pose. */
function accelerationChangeEnergy(series: ISensorSeries): IEnergySample[] {
  const rows: { timestampMs: number; x: number; y: number; z: number }[] = [];
  for (let index = 0; index < series.timestampsMs.length; index++) {
    const timestampMs = series.timestampsMs[index];
    const x = series.x[index];
    const y = series.y[index];
    const z = series.z[index];
    const sampleIsComplete =
      timestampMs !== undefined && x !== undefined && y !== undefined && z !== undefined;
    if (sampleIsComplete) {
      rows.push({ timestampMs, x, y, z });
    }
  }
  rows.sort((first, second) => first.timestampMs - second.timestampMs);

  const energy: IEnergySample[] = [];
  for (let index = 1; index < rows.length; index++) {
    const current = rows[index];
    const previous = rows[index - 1];
    if (current === undefined || previous === undefined) {
      continue;
    }

    const xChange = current.x - previous.x;
    const yChange = current.y - previous.y;
    const zChange = current.z - previous.z;
    energy.push({
      timestampMs: current.timestampMs,
      energy: magnitude3(xChange, yChange, zChange),
    });
  }

  return energy;
}

/** The odd/even pattern positions are converted once so lag tests do not repeatedly reinterpret them. */
function patternSegments(patternMs: number[], startMs: number): IPatternSegment[] {
  const segments: IPatternSegment[] = [];
  let segmentStartMs = startMs;
  for (let index = 0; index < patternMs.length; index++) {
    const durationMs = patternMs[index];
    if (durationMs === undefined) {
      continue;
    }

    segments.push({
      on: index % 2 === 0,
      startMs: segmentStartMs,
      endMs: segmentStartMs + durationMs,
    });
    segmentStartMs += durationMs;
  }

  return segments;
}

/** Binary expected vibration is enough because correlation measures shape, not vibration strength. */
function patternIsOn(segments: IPatternSegment[], timestampMs: number, lagMs: number): number {
  for (const segment of segments) {
    const shiftedStartMs = segment.startMs + lagMs;
    const shiftedEndMs = segment.endMs + lagMs;
    const sampleIsInsideOnSegment =
      segment.on && timestampMs >= shiftedStartMs && timestampMs < shiftedEndMs;
    if (sampleIsInsideOnSegment) {
      return 1;
    }
  }

  return 0;
}

/** Exact constants fail closed as absent vibration instead of receiving no-data for free. */
function valuesVary(values: number[]): boolean {
  const firstValue = values[0];
  if (firstValue === undefined) {
    return false;
  }

  for (const value of values) {
    if (value !== firstValue) {
      return true;
    }
  }

  return false;
}

/** A flat acceleration stream cannot contain the requested vibration pattern. */
function flatSignalFailure(energySamples: number): IPulseCheckOutput {
  return {
    check: PULSE_CHECK.BUZZ,
    result: PULSE_CHECK_RESULT.FAIL,
    facts: { correlation: 0, lagMs: 0, energySamples },
  };
}

/** Missing accelerometer data or the buzz event earns nothing because the pattern cannot be compared. */
function noData(): IPulseCheckOutput {
  return { check: PULSE_CHECK.BUZZ, result: PULSE_CHECK_RESULT.NO_DATA, facts: {} };
}
