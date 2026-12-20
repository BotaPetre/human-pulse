import {
  ANSWER_EVENT,
  PULSE_CHECK,
  PULSE_CHECK_RESULT,
  type PulseCheckResult,
} from '../../domain.ts';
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

  const energy = accelerationChangeEnergy(series);
  const segments = patternSegments(input.humanTask.buzzPatternMs, buzzStartedMs);
  const patternEndMs =
    buzzStartedMs + input.humanTask.buzzPatternMs.reduce((sum, ms) => sum + ms, 0);
  const windowStartMs = buzzStartedMs - settings.leadMs;
  const windowEndMs = patternEndMs + settings.afterMs;
  const windowEnergy: IEnergySample[] = [];
  for (const sample of energy) {
    if (sample.timestampMs >= windowStartMs && sample.timestampMs <= windowEndMs) {
      windowEnergy.push(sample);
    }
  }
  if (windowEnergy.length < MIN_BUZZ_ENERGY_SAMPLES) {
    return noData();
  }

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
    if (match !== undefined && (bestCorrelation === undefined || match > bestCorrelation)) {
      bestCorrelation = match;
      bestLagMs = lagMs;
    }
  }
  if (bestCorrelation === undefined) {
    return noData();
  }

  let result: PulseCheckResult = PULSE_CHECK_RESULT.FAIL;
  if (bestCorrelation >= settings.minCorrelation) {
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
    if (timestampMs !== undefined && x !== undefined && y !== undefined && z !== undefined) {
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

    energy.push({
      timestampMs: current.timestampMs,
      energy: magnitude3(current.x - previous.x, current.y - previous.y, current.z - previous.z),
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
    if (
      segment.on &&
      timestampMs >= segment.startMs + lagMs &&
      timestampMs < segment.endMs + lagMs
    ) {
      return 1;
    }
  }

  return 0;
}

/** Missing accelerometer data or the buzz event earns nothing because the pattern cannot be compared. */
function noData(): IPulseCheckOutput {
  return { check: PULSE_CHECK.BUZZ, result: PULSE_CHECK_RESULT.NO_DATA, facts: {} };
}
