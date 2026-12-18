import { isDeepStrictEqual } from 'node:util';
import { Ajv } from 'ajv';
import formatsPlugin from 'ajv-formats';
import {
  EXAM_MAX_ATTEMPTS,
  type ExamRepository,
  type IExam,
  type IHumanTask,
} from '../repositories/exam.repository.ts';
import type { IProofChecker, IProofLogFacts } from './proof/android.proof.ts';

export interface IVerifyRequest {
  examGUID: string;
  proof: {
    certificateChain: string[];
    signature: string;
  };
  answer: string;
}

export interface IVerifyResponse {
  verdict: 'pass' | 'fail';
  attempt: number;
  attemptsLeft: number;
  reasons: string[];
}

export interface IVerifyCompletion {
  response: IVerifyResponse;
  logFacts: IProofLogFacts;
  proofDetail: string | undefined;
}

interface ISensorSeries {
  t: number[];
  x: number[];
  y: number[];
  z: number[];
}

interface IVerifyAnswer {
  examGUID: string;
  humanTask: IHumanTask;
  sensors: {
    accelerometer?: ISensorSeries;
    gyroscope?: ISensorSeries;
    gravity?: ISensorSeries;
    rotationVector?: ISensorSeries;
  };
  events: { name: string; t: number }[];
}

/**
 * Carries the public status and error code separately, so sensor data or proof details never leak
 * into a response by accident.
 */
export class VerifyHttpError extends Error {
  readonly statusCode: number;
  readonly code: string;
  readonly detail: string | undefined;

  constructor(statusCode: number, code: string, detail?: string) {
    super(code);
    this.statusCode = statusCode;
    this.code = code;
    this.detail = detail;
  }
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
  required: ['t', 'x', 'y', 'z'],
  additionalProperties: false,
  properties: {
    t: sensorListSchema,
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
    tiltDirection: { type: 'string', enum: ['left', 'right', 'forward', 'back'] },
    tiltMinDeg: { type: 'number' },
    tiltHoldMs: { type: 'number' },
    placementOrientation: { type: 'string', enum: ['faceDown'] },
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
        required: ['name', 't'],
        additionalProperties: false,
        properties: {
          name: { type: 'string', maxLength: EVENT_NAME_MAX_LENGTH },
          t: { type: 'number' },
        },
      },
    },
  },
} as const;

const validateAnswer = createAnswerValidator();

/**
 * Runs verification in the safety order the api promises: cheap exam state first, device proof before
 * signature parsing, and the untrusted JSON answer only after its signature is valid.
 */
export class VerifyService {
  private readonly repository: ExamRepository;
  private readonly proofChecker: IProofChecker;

  constructor(repository: ExamRepository, proofChecker: IProofChecker) {
    this.repository = repository;
    this.proofChecker = proofChecker;
  }

  /** Starts and finishes the attempt around every outcome, so attempts are never lost or duplicated. */
  async verify(request: IVerifyRequest): Promise<IVerifyCompletion> {
    const exam = this.repository.find(request.examGUID);
    if (exam === undefined) {
      throw new VerifyHttpError(404, 'exam-not-found');
    }

    const attemptStart = this.repository.startAttempt(exam);
    if (!attemptStart.started) {
      throw new VerifyHttpError(409, attemptStart.reason);
    }

    let passed = false;
    try {
      const completion = await this.verifyStartedAttempt(exam, request, attemptStart.attempt);
      passed = completion.response.verdict === 'pass';
      return completion;
    } finally {
      this.repository.finishAttempt(exam, passed);
    }
  }

  /** Performs the ordered security checks after the repository has committed one attempt. */
  private async verifyStartedAttempt(
    exam: IExam,
    request: IVerifyRequest,
    attempt: number,
  ): Promise<IVerifyCompletion> {
    if (exam.platform !== 'android') {
      throw new VerifyHttpError(400, 'platform-not-supported');
    }

    const answerBytes = Buffer.from(request.answer, 'utf8');
    const proofResult = await this.proofChecker.check({
      certificateChain: request.proof.certificateChain,
      signature: request.proof.signature,
      answerBytes,
      deviceTask: exam.deviceTask,
    });

    if (proofResult.status === 'unavailable') {
      throw new VerifyHttpError(503, 'device-proof-unavailable', proofResult.detail);
    }
    if (proofResult.status === 'fail') {
      return this.completion(exam, attempt, 'fail', [proofResult.reason], proofResult);
    }

    const answer = parseAnswer(request.answer);
    const answerMatchesExam =
      answer.examGUID === exam.examGUID && isDeepStrictEqual(answer.humanTask, exam.humanTask);
    if (!answerMatchesExam) {
      return this.completion(exam, attempt, 'fail', ['answer-mismatch'], proofResult);
    }

    return this.completion(exam, attempt, 'pass', [], proofResult);
  }

  /** Keeps public response fields separate from internal proof details that may only be logged. */
  private completion(
    exam: IExam,
    attempt: number,
    verdict: 'pass' | 'fail',
    reasons: string[],
    proofResult: { logFacts: IProofLogFacts; detail?: string | undefined },
  ): IVerifyCompletion {
    return {
      response: {
        verdict,
        attempt,
        attemptsLeft: EXAM_MAX_ATTEMPTS - exam.attemptsUsed,
        reasons,
      },
      logFacts: proofResult.logFacts,
      proofDetail: proofResult.detail,
    };
  }
}

/** Parses and validates the answer only after the chip signature has already protected its bytes. */
function parseAnswer(answer: string): IVerifyAnswer {
  let parsed: unknown;
  try {
    parsed = JSON.parse(answer);
  } catch {
    throw new VerifyHttpError(400, 'bad-answer');
  }

  if (!validateAnswer(parsed)) {
    throw new VerifyHttpError(400, 'bad-answer');
  }

  return parsed as IVerifyAnswer;
}

/** Uses Fastify's Ajv behavior for the inner JSON text: no coercion, no removal, no unknown fields. */
function createAnswerValidator() {
  const ajv = new Ajv({ removeAdditional: false, coerceTypes: false });
  formatsPlugin.default(ajv);

  return ajv.compile(answerSchema);
}
