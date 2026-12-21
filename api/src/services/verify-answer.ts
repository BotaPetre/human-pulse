import { Ajv } from 'ajv';
import formatsPlugin from 'ajv-formats';
import { PLACEMENT_ORIENTATION, TILT_DIRECTION_VALUES } from '../domain/exam.ts';
import type {
  IAnswerEvent,
  ISensorSeries,
  IVerifyAnswerSensors,
} from '../libraries/pulse/index.ts';
import type { IExam, IHumanTask } from '../repositories/exam.repository.ts';

export interface IVerifyAnswer {
  examGUID: string;
  humanTask: IHumanTask;
  sensors: IVerifyAnswerSensors;
  events: IAnswerEvent[];
}

interface IAnswerStructureInspection {
  valid: boolean;
  recordingSpanMs: number;
}

// A 30 s run at a fast 100 Hz sensor rate has 3000 values per channel; this leaves some headroom.
const SENSOR_LIST_MAX_ITEMS = 4096;
const EVENT_LIST_MAX_ITEMS = 1024;
const EVENT_NAME_MAX_LENGTH = 64;
const BUZZ_PATTERN_MAX_ITEMS = 32;

const sensorListSchema = {
  type: 'array',
  items: { type: 'number' },
  maxItems: SENSOR_LIST_MAX_ITEMS,
} as const;

const sensorSeriesSchema = {
  type: 'object',
  required: ['timestampsMs', 'x', 'y', 'z'],
  additionalProperties: false,
  properties: {
    timestampsMs: sensorListSchema,
    x: sensorListSchema,
    y: sensorListSchema,
    z: sensorListSchema,
  },
} as const;

const humanTaskSchema = {
  type: 'object',
  required: [
    'tiltDirection',
    'tiltMinDeg',
    'tiltHoldMs',
    'placementOrientation',
    'buzzPatternMs',
    'maxRunMs',
  ],
  additionalProperties: false,
  properties: {
    tiltDirection: { type: 'string', enum: TILT_DIRECTION_VALUES },
    tiltMinDeg: { type: 'number' },
    tiltHoldMs: { type: 'number' },
    placementOrientation: { type: 'string', enum: [PLACEMENT_ORIENTATION.FACE_DOWN] },
    buzzPatternMs: {
      type: 'array',
      items: { type: 'number' },
      maxItems: BUZZ_PATTERN_MAX_ITEMS,
    },
    maxRunMs: { type: 'number' },
  },
} as const;

const answerSchema = {
  type: 'object',
  required: ['examGUID', 'humanTask', 'sensors', 'events'],
  additionalProperties: false,
  properties: {
    examGUID: { type: 'string', format: 'uuid', maxLength: 36 },
    humanTask: humanTaskSchema,
    sensors: {
      type: 'object',
      additionalProperties: false,
      properties: {
        // Add a later sensor beside these four; its shape stays the same and never changes meaning.
        accelerometer: sensorSeriesSchema,
        gyroscope: sensorSeriesSchema,
        gravity: sensorSeriesSchema,
        rotationVector: sensorSeriesSchema,
      },
    },
    events: {
      type: 'array',
      maxItems: EVENT_LIST_MAX_ITEMS,
      items: {
        type: 'object',
        required: ['name', 'timestampMs'],
        additionalProperties: false,
        properties: {
          name: { type: 'string', maxLength: EVENT_NAME_MAX_LENGTH },
          timestampMs: { type: 'number' },
        },
      },
    },
  },
} as const;

const validateAnswer = createAnswerValidator();

/** Parses and validates the inner JSON answer only after the chip signature has protected its bytes. */
export function parseVerifyAnswer(answer: string): IVerifyAnswer | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(answer);
  } catch {
    return undefined;
  }

  if (!validateAnswer(parsed)) {
    return undefined;
  }

  return parsed as IVerifyAnswer;
}

/** Server elapsed time and array invariants bound what a real phone could have recorded for this exam. */
export function isAnswerStructureValid(answer: IVerifyAnswer, exam: IExam, nowMs: number): boolean {
  const inspection = inspectAnswerStructure(answer);
  if (!inspection.valid) {
    return false;
  }
  if (inspection.recordingSpanMs > exam.humanTask.maxRunMs) {
    return false;
  }

  const serverElapsedMs = nowMs - exam.createdAt;
  if (serverElapsedMs < inspection.recordingSpanMs) {
    return false;
  }

  const buzzDurationMs = exam.humanTask.buzzPatternMs.reduce((sum, ms) => sum + ms, 0);
  const minimumTaskMs = exam.humanTask.tiltHoldMs + buzzDurationMs;

  return serverElapsedMs >= minimumTaskMs;
}

/** Uses Fastify's Ajv behavior for the inner JSON text: no coercion, no removal, no unknown fields. */
function createAnswerValidator() {
  const ajv = new Ajv({ removeAdditional: false, coerceTypes: false });
  formatsPlugin.default(ajv);

  return ajv.compile(answerSchema);
}

/** Structural impossibilities mean tampering or an app bug, so they fail before pulse mode is considered. */
function inspectAnswerStructure(answer: IVerifyAnswer): IAnswerStructureInspection {
  let valid = true;
  let recordingSpanMs = 0;
  const sensorSeriesList = Object.values(answer.sensors);
  for (const series of sensorSeriesList) {
    if (series === undefined) {
      continue;
    }
    if (!sensorSeriesLengthsMatch(series)) {
      valid = false;
    }

    let previousTimestampMs: number | undefined;
    for (const timestampMs of series.timestampsMs) {
      if (timestampMs < 0) {
        valid = false;
      }
      if (previousTimestampMs !== undefined && timestampMs <= previousTimestampMs) {
        valid = false;
      }
      if (timestampMs > recordingSpanMs) {
        recordingSpanMs = timestampMs;
      }
      previousTimestampMs = timestampMs;
    }
  }

  for (const event of answer.events) {
    if (event.timestampMs < 0) {
      valid = false;
    }
    if (event.timestampMs > recordingSpanMs) {
      recordingSpanMs = event.timestampMs;
    }
  }

  return { valid, recordingSpanMs };
}

/** Parallel sensor arrays are indexed together, so unequal lengths make every later physical check meaningless. */
function sensorSeriesLengthsMatch(series: ISensorSeries): boolean {
  const timestampCount = series.timestampsMs.length;
  return (
    series.x.length === timestampCount &&
    series.y.length === timestampCount &&
    series.z.length === timestampCount
  );
}
