import {
  ANSWER_EVENT,
  PULSE_CHECK,
  PULSE_CHECK_RESULT,
  type PulseCheckResult,
} from './pulse.constants.ts';
import type { IPulseCheckOutput, IPulseInput, ITremorPulseSettings } from './pulse.types.ts';
import { eventTimestampMs, median, rootMeanSquare, sampleIntervalsMs } from './pulse-utils.ts';

const RADIANS_TO_DEGREES = 180 / Math.PI;

/** Hand tremor adds a small high-frequency signal that is difficult for simple robot rigs to reproduce. */
export function checkTremor(input: IPulseInput, settings: ITremorPulseSettings): IPulseCheckOutput {
  const series = input.sensors.gyroscope;
  const tiltPromptMs = eventTimestampMs(input.events, ANSWER_EVENT.TILT_PROMPT_SHOWN);
  const placePromptMs = eventTimestampMs(input.events, ANSWER_EVENT.PLACE_PROMPT_SHOWN);
  if (series === undefined || tiltPromptMs === undefined || placePromptMs === undefined) {
    return noData();
  }

  // The held-hand period starts at the tilt prompt and is capped to bound CPU use.
  const availableWindowMs = placePromptMs - tiltPromptMs;
  if (availableWindowMs < settings.minWindowMs) {
    return noData();
  }

  let windowMs = availableWindowMs;
  if (windowMs > settings.maxWindowMs) {
    windowMs = settings.maxWindowMs;
  }
  const windowEndMs = tiltPromptMs + windowMs;

  const rows: { x: number; y: number; z: number; timestampMs: number }[] = [];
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

    const sampleIsInsideWindow = timestampMs >= tiltPromptMs && timestampMs < windowEndMs;
    if (!sampleIsInsideWindow) {
      continue;
    }

    rows.push({ timestampMs, x, y, z });
  }
  rows.sort((first, second) => first.timestampMs - second.timestampMs);
  if (rows.length < settings.minSamples) {
    return noData();
  }

  const timestampsMs = rows.map((row) => row.timestampMs);
  const medianIntervalMs = median(sampleIntervalsMs(timestampsMs));
  if (medianIntervalMs === undefined || medianIntervalMs <= 0) {
    return noData();
  }
  const sampleHz = 1000 / medianIntervalMs;

  // Compare axes independently because hand tremor may be clearest on any one axis.
  const xValues = centerValues(rows.map((row) => row.x));
  const yValues = centerValues(rows.map((row) => row.y));
  const zValues = centerValues(rows.map((row) => row.z));

  let bandRatio = 0;
  const xRatio = frequencyBandRatio(xValues, sampleHz, settings);
  const yRatio = frequencyBandRatio(yValues, sampleHz, settings);
  const zRatio = frequencyBandRatio(zValues, sampleHz, settings);
  if (xRatio !== undefined && xRatio > bandRatio) {
    bandRatio = xRatio;
  }
  if (yRatio !== undefined && yRatio > bandRatio) {
    bandRatio = yRatio;
  }
  if (zRatio !== undefined && zRatio > bandRatio) {
    bandRatio = zRatio;
  }

  const magnitudes: number[] = [];
  for (let index = 0; index < rows.length; index++) {
    const x = xValues[index];
    const y = yValues[index];
    const z = zValues[index];
    if (x !== undefined && y !== undefined && z !== undefined) {
      magnitudes.push(Math.sqrt(x * x + y * y + z * z) * RADIANS_TO_DEGREES);
    }
  }
  const gyroRmsDegS = rootMeanSquare(magnitudes);

  const tremorBandIsPresent = bandRatio >= settings.minBandRatio;
  let result: PulseCheckResult = PULSE_CHECK_RESULT.FAIL;
  if (tremorBandIsPresent) {
    result = PULSE_CHECK_RESULT.PASS;
  }

  const facts: Record<string, number> = {
    bandRatio,
    sampleHz,
    windowMs,
    sampleCount: rows.length,
  };
  if (gyroRmsDegS !== undefined) {
    facts.gyroRmsDegS = gyroRmsDegS;
  }

  return { check: PULSE_CHECK.TREMOR, result, facts };
}

/** Centering removes sensor bias so the frequency measurement reflects motion rather than a constant offset. */
function centerValues(values: number[]): number[] {
  let total = 0;
  for (const value of values) {
    total += value;
  }
  const mean = total / values.length;

  return values.map((value) => value - mean);
}

/** A small Goertzel pass measures only the useful frequency range without adding an FFT dependency. */
function frequencyBandRatio(
  values: number[],
  sampleHz: number,
  settings: ITremorPulseSettings,
): number | undefined {
  const count = values.length;
  if (count < settings.minSamples) {
    return undefined;
  }

  let bandPower = 0;
  let totalPower = 0;
  const mean = values.reduce((sum, value) => sum + value, 0) / count;
  for (let bin = 1; bin <= count / 2; bin++) {
    const frequencyHz = (bin * sampleHz) / count;
    if (frequencyHz < settings.totalLowHz || frequencyHz > settings.totalHighHz) {
      continue;
    }

    const power = goertzelPower(values, mean, bin);
    totalPower += power;
    if (frequencyHz >= settings.tremorLowHz && frequencyHz <= settings.tremorHighHz) {
      bandPower += power;
    }
  }
  if (totalPower === 0) {
    return undefined;
  }

  const frequencyBandRatio = bandPower / totalPower;

  return frequencyBandRatio;
}

/** Goertzel power evaluates one frequency bin in linear time and avoids trigonometry inside the sample loop. */
function goertzelPower(values: number[], mean: number, bin: number): number {
  const count = values.length;
  const coefficient = 2 * Math.cos((2 * Math.PI * bin) / count);
  let previous = 0;
  let previousPrevious = 0;
  for (let index = 0; index < count; index++) {
    const value = values[index];
    if (value === undefined) {
      continue;
    }

    const window = 0.5 - 0.5 * Math.cos((2 * Math.PI * index) / (count - 1));
    const current = (value - mean) * window + coefficient * previous - previousPrevious;
    previousPrevious = previous;
    previous = current;
  }

  const frequencyBinPower =
    previousPrevious * previousPrevious +
    previous * previous -
    coefficient * previous * previousPrevious;

  return frequencyBinPower;
}

/** Missing events or gyroscope data earns nothing because a held-hand window cannot be established. */
function noData(): IPulseCheckOutput {
  return { check: PULSE_CHECK.TREMOR, result: PULSE_CHECK_RESULT.NO_DATA, facts: {} };
}
