import type { TiltDirection } from '../../domain/exam.ts';
import { TILT_DIRECTION } from '../../domain/exam.ts';
import type { ISensorSeries } from './pulse.types.ts';

export interface IQuaternion {
  x: number;
  y: number;
  z: number;
  w: number;
}

const RADIANS_TO_DEGREES = 180 / Math.PI;

/** Android sends only the vector part, so reconstruction gives the checks one canonical quaternion form. */
export function quaternionFromRotationVector(
  x: number,
  y: number,
  z: number,
): IQuaternion | undefined {
  const vectorLengthSquared = x * x + y * y + z * z;
  if (vectorLengthSquared > 1.000001) {
    return undefined;
  }

  let scalarSquared = 1 - vectorLengthSquared;
  if (scalarSquared < 0) {
    scalarSquared = 0;
  }

  return { x, y, z, w: Math.sqrt(scalarSquared) };
}

/** Relative rotation uses the starting pose as the reference, which makes small tilt angles comparable. */
export function relativeRotationDegrees(
  baseline: IQuaternion,
  current: IQuaternion,
): [number, number, number] {
  const baselineInverse = quaternionConjugate(baseline);
  const relative = quaternionMultiply(baselineInverse, current);
  return quaternionToRotationVectorDegrees(relative);
}

/** The requested direction maps to one signed device axis, while the other axes remain irrelevant here. */
export function tiltAxisComponent(x: number, y: number, direction: TiltDirection): number {
  if (direction === TILT_DIRECTION.FORWARD) {
    return -x;
  }
  if (direction === TILT_DIRECTION.BACK) {
    return x;
  }
  if (direction === TILT_DIRECTION.LEFT) {
    return -y;
  }

  return y;
}

/** Baseline selection uses the sample nearest the prompt because phones do not sample exactly on event times. */
export function nearestSampleIndex(series: ISensorSeries, timestampMs: number): number | undefined {
  let bestIndex: number | undefined;
  let bestDistance = Number.POSITIVE_INFINITY;
  for (let index = 0; index < series.timestampsMs.length; index++) {
    const sampleTimestamp = series.timestampsMs[index];
    if (sampleTimestamp === undefined) {
      continue;
    }

    const distance = Math.abs(sampleTimestamp - timestampMs);
    if (distance < bestDistance) {
      bestDistance = distance;
      bestIndex = index;
    }
  }

  return bestIndex;
}

/** Quaternion multiplication keeps the rotation math explicit instead of depending on a runtime library. */
function quaternionMultiply(first: IQuaternion, second: IQuaternion): IQuaternion {
  return {
    x: first.w * second.x + first.x * second.w + first.y * second.z - first.z * second.y,
    y: first.w * second.y - first.x * second.z + first.y * second.w + first.z * second.x,
    z: first.w * second.z + first.x * second.y - first.y * second.x + first.z * second.w,
    w: first.w * second.w - first.x * second.x - first.y * second.y - first.z * second.z,
  };
}

/** Inverting a unit quaternion is only a conjugate, which avoids noisy division by length. */
function quaternionConjugate(rotation: IQuaternion): IQuaternion {
  return { x: -rotation.x, y: -rotation.y, z: -rotation.z, w: rotation.w };
}

/** Axis-angle degrees are the common unit shared by rotation-vector tilt and integrated gyroscope motion. */
function quaternionToRotationVectorDegrees(rotation: IQuaternion): [number, number, number] {
  let normalized = rotation;
  if (rotation.w < 0) {
    normalized = { x: -rotation.x, y: -rotation.y, z: -rotation.z, w: -rotation.w };
  }

  const vectorLength = Math.sqrt(
    normalized.x * normalized.x + normalized.y * normalized.y + normalized.z * normalized.z,
  );
  if (vectorLength < 0.000001) {
    return [0, 0, 0];
  }

  const angleRadians = 2 * Math.atan2(vectorLength, normalized.w);
  const angleDegrees = angleRadians * RADIANS_TO_DEGREES;
  const scale = angleDegrees / vectorLength;

  return [normalized.x * scale, normalized.y * scale, normalized.z * scale];
}
