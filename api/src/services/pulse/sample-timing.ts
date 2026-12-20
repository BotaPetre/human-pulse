import { PULSE_CHECK, PULSE_CHECK_RESULT, type PulseCheckResult } from '../../domain.ts';
import type {
  IPulseCheckOutput,
  IPulseInput,
  ISampleTimingPulseSettings,
  ISensorSeries,
} from './pulse.types.ts';
import { median, sampleIntervalsMs } from './pulse-utils.ts';

const MIN_TIMING_SAMPLES = 5;

/** Real sensors have characteristic cadences, so impossible rates and large gaps reduce confidence. */
export function checkSampleTiming(
  input: IPulseInput,
  settings: ISampleTimingPulseSettings,
): IPulseCheckOutput {
  const seriesList = presentSensorSeries(input);
  if (seriesList.length === 0) {
    return noData();
  }

  // A handful of samples cannot establish either cadence or jitter, so it is insufficient evidence.
  const everySeriesHasEnoughSamples = seriesList.every(
    (series) => series.timestampsMs.length >= MIN_TIMING_SAMPLES,
  );
  if (!everySeriesHasEnoughSamples) {
    return noData();
  }

  // Measure each supplied stream independently because one impossible stream reduces confidence.
  let everySensorTimingIsPlausible = true;
  let sensorCount = 0;
  let fastestMedianMs: number | undefined;
  let slowestMedianMs: number | undefined;
  let maxObservedJitterRatio = 0;
  for (const series of seriesList) {
    const intervals = sampleIntervalsMs(series.timestampsMs);
    const medianIntervalMs = median(intervals);
    if (medianIntervalMs === undefined || medianIntervalMs <= 0) {
      everySensorTimingIsPlausible = false;
      continue;
    }

    sensorCount++;
    if (fastestMedianMs === undefined || medianIntervalMs < fastestMedianMs) {
      fastestMedianMs = medianIntervalMs;
    }
    if (slowestMedianMs === undefined || medianIntervalMs > slowestMedianMs) {
      slowestMedianMs = medianIntervalMs;
    }

    const jitterRatio = timingJitterRatio(intervals, medianIntervalMs);
    if (jitterRatio !== undefined && jitterRatio > maxObservedJitterRatio) {
      maxObservedJitterRatio = jitterRatio;
    }

    const medianIntervalIsPlausible =
      medianIntervalMs >= settings.minIntervalMs && medianIntervalMs <= settings.maxIntervalMs;

    let jitterIsPlausible = false;
    if (jitterRatio !== undefined) {
      jitterIsPlausible =
        jitterRatio >= settings.minJitterRatio && jitterRatio <= settings.maxJitterRatio;
    }

    const sensorTimingIsPlausible = medianIntervalIsPlausible && jitterIsPlausible;
    if (!sensorTimingIsPlausible) {
      everySensorTimingIsPlausible = false;
    }
  }

  if (sensorCount === 0) {
    return noData();
  }

  // Every supplied sensor must pass; one impossible stream is enough to fail the check.
  let result: PulseCheckResult = PULSE_CHECK_RESULT.FAIL;
  if (everySensorTimingIsPlausible) {
    result = PULSE_CHECK_RESULT.PASS;
  }

  // Report only aggregate timing facts, never the underlying timestamp series.
  const facts: Record<string, number> = {
    sensorCount,
    maxObservedJitterRatio,
  };
  if (fastestMedianMs !== undefined) {
    facts.fastestMedianMs = fastestMedianMs;
  }
  if (slowestMedianMs !== undefined) {
    facts.slowestMedianMs = slowestMedianMs;
  }

  return { check: PULSE_CHECK.SAMPLE_TIMING, result, facts };
}

/** Optional sensors are ignored, while every supplied stream must defend its own timing. */
function presentSensorSeries(input: IPulseInput): ISensorSeries[] {
  const seriesList: ISensorSeries[] = [];
  if (input.sensors.accelerometer !== undefined) {
    seriesList.push(input.sensors.accelerometer);
  }
  if (input.sensors.gyroscope !== undefined) {
    seriesList.push(input.sensors.gyroscope);
  }
  if (input.sensors.gravity !== undefined) {
    seriesList.push(input.sensors.gravity);
  }
  if (input.sensors.rotationVector !== undefined) {
    seriesList.push(input.sensors.rotationVector);
  }

  return seriesList;
}

/** Median absolute deviation makes occasional delivery bursts visible without one gap dominating the result. */
function timingJitterRatio(intervals: number[], medianIntervalMs: number): number | undefined {
  const deviations: number[] = [];
  for (const interval of intervals) {
    deviations.push(Math.abs(interval - medianIntervalMs));
  }

  const medianDeviationMs = median(deviations);
  if (medianDeviationMs === undefined || medianIntervalMs === 0) {
    return undefined;
  }

  const jitterRatio = medianDeviationMs / medianIntervalMs;

  return jitterRatio;
}

/** Missing or very short sensor streams earn nothing because cadence cannot be established. */
function noData(): IPulseCheckOutput {
  return {
    check: PULSE_CHECK.SAMPLE_TIMING,
    result: PULSE_CHECK_RESULT.NO_DATA,
    facts: {},
  };
}
