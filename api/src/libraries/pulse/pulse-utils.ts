import type { IAnswerEvent } from './pulse.types.ts';

/** Event names are the only timing anchors shared by the app and these pure checks. */
export function eventTimestampMs(events: IAnswerEvent[], name: string): number | undefined {
  for (const event of events) {
    if (event.name === name) {
      return event.timestampMs;
    }
  }

  return undefined;
}

/** Medians keep one bad sensor gap from deciding whether the whole stream looks plausible. */
export function median(values: number[]): number | undefined {
  if (values.length === 0) {
    return undefined;
  }

  const sorted = [...values].sort((first, second) => first - second);
  const middle = Math.floor(sorted.length / 2);
  const upper = sorted[middle];
  if (upper === undefined) {
    return undefined;
  }
  if (sorted.length % 2 === 1) {
    return upper;
  }

  const lower = sorted[middle - 1];
  if (lower === undefined) {
    return undefined;
  }

  const medianValue = (lower + upper) / 2;

  return medianValue;
}

/** Sample timing checks work on gaps rather than absolute timestamps because recording starts at zero. */
export function sampleIntervalsMs(timestampsMs: number[]): number[] {
  const intervals: number[] = [];
  for (let index = 1; index < timestampsMs.length; index++) {
    const current = timestampsMs[index];
    const previous = timestampsMs[index - 1];
    if (current !== undefined && previous !== undefined) {
      intervals.push(current - previous);
    }
  }

  return intervals;
}

/** Root mean square measures small motion energy without letting positive and negative noise cancel. */
export function rootMeanSquare(values: number[]): number | undefined {
  if (values.length === 0) {
    return undefined;
  }

  let squares = 0;
  for (const value of values) {
    squares += value * value;
  }

  const meanSquare = squares / values.length;
  const rootMeanSquareValue = Math.sqrt(meanSquare);

  return rootMeanSquareValue;
}

/**
 * Returns Pearson correlation from -1 to 1. Positive values mean the waveforms rise and fall
 * together, zero means no linear relationship, and negative values mean they move oppositely.
 */
export function correlation(first: number[], second: number[]): number | undefined {
  const count = Math.min(first.length, second.length);
  if (count < 5) {
    return undefined;
  }

  let firstTotal = 0;
  let secondTotal = 0;
  for (let index = 0; index < count; index++) {
    const firstValue = first[index];
    const secondValue = second[index];
    if (firstValue !== undefined && secondValue !== undefined) {
      firstTotal += firstValue;
      secondTotal += secondValue;
    }
  }
  const firstMean = firstTotal / count;
  const secondMean = secondTotal / count;

  let covariance = 0;
  let firstVariance = 0;
  let secondVariance = 0;
  for (let index = 0; index < count; index++) {
    const firstValue = first[index];
    const secondValue = second[index];
    if (firstValue !== undefined && secondValue !== undefined) {
      const firstDelta = firstValue - firstMean;
      const secondDelta = secondValue - secondMean;
      covariance += firstDelta * secondDelta;
      firstVariance += firstDelta * firstDelta;
      secondVariance += secondDelta * secondDelta;
    }
  }

  const combinedSpread = Math.sqrt(firstVariance * secondVariance);
  if (combinedSpread === 0) {
    return undefined;
  }

  const normalizedCorrelation = covariance / combinedSpread;

  return normalizedCorrelation;
}

/** Vector magnitude is needed often enough that centralizing it avoids inconsistent axis handling. */
export function magnitude3(x: number, y: number, z: number): number {
  return Math.sqrt(x * x + y * y + z * z);
}
