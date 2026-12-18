import { isDeepStrictEqual } from 'node:util';
import {
  API_ERROR,
  EXAM_PLATFORM,
  PLACEMENT_ORIENTATION,
  PROOF_STATUS,
  TILT_DIRECTION_VALUES,
  VERDICT,
  VERIFY_FAILURE_REASON,
  type Verdict,
} from '../domain.ts';
import { HTTP_STATUS } from '../http-status.ts';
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
  verdict: Verdict;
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
  timestampsMs: number[];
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
  events: { name: string; timestampMs: number }[];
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

  /**
   * Starts and finishes the attempt around every outcome. Reservation deliberately stays outside
   * the try because finishAttempt must only release an attempt that was successfully acquired.
   */
  async verify(request: IVerifyRequest): Promise<IVerifyCompletion> {
    const exam = this.repository.find(request.examGUID);
    if (exam === undefined) {
      throw new VerifyHttpError(HTTP_STATUS.NOT_FOUND, API_ERROR.EXAM_NOT_FOUND);
    }

    const attemptStart = this.repository.startAttempt(exam);
    if (!attemptStart.started) {
      throw new VerifyHttpError(HTTP_STATUS.CONFLICT, attemptStart.reason);
    }

    let passed = false;
    try {
      const completion = await this.verifyExamAnswer(exam, request, attemptStart.attempt);
      passed = completion.response.verdict === VERDICT.PASS;
      return completion;
    } finally {
      this.repository.finishAttempt(exam, passed);
    }
  }

  /**
   * Checks one reserved exam answer: platform support, device proof, chip signature, and equality
   * with the stored exam. Attempt reservation and release remain the caller's responsibility.
   */
  private async verifyExamAnswer(
    exam: IExam,
    request: IVerifyRequest,
    attempt: number,
  ): Promise<IVerifyCompletion> {
    if (exam.platform !== EXAM_PLATFORM.ANDROID) {
      throw new VerifyHttpError(HTTP_STATUS.BAD_REQUEST, API_ERROR.PLATFORM_NOT_SUPPORTED);
    }

    const answerBytes = Buffer.from(request.answer, 'utf8');
    const proofResult = await this.proofChecker.check({
      certificateChain: request.proof.certificateChain,
      signature: request.proof.signature,
      answerBytes,
      deviceTask: exam.deviceTask,
    });

    if (proofResult.status === PROOF_STATUS.UNAVAILABLE) {
      throw new VerifyHttpError(
        HTTP_STATUS.SERVICE_UNAVAILABLE,
        API_ERROR.DEVICE_PROOF_UNAVAILABLE,
        proofResult.detail,
      );
    }
    if (proofResult.status === PROOF_STATUS.FAIL) {
      return this.completion(exam, attempt, VERDICT.FAIL, [proofResult.reason], proofResult);
    }

    const answer = parseAnswer(request.answer);
    const answerMatchesExam =
      answer.examGUID === exam.examGUID && isDeepStrictEqual(answer.humanTask, exam.humanTask);
    if (!answerMatchesExam) {
      return this.completion(
        exam,
        attempt,
        VERDICT.FAIL,
        [VERIFY_FAILURE_REASON.ANSWER_MISMATCH],
        proofResult,
      );
    }

    return this.completion(exam, attempt, VERDICT.PASS, [], proofResult);
  }

  /** Builds separate public response and internal log fields so proof details are never inside the object returned to the phone. */
  private completion(
    exam: IExam,
    attempt: number,
    verdict: Verdict,
    reasons: string[],
    proofResult: { logFacts: IProofLogFacts; detail?: string | undefined },
  ): IVerifyCompletion {
    return {
      // user-facing data
      response: {
        verdict,
        attempt,
        attemptsLeft: EXAM_MAX_ATTEMPTS - exam.attemptsUsed,
        reasons,
      },
      // internal use only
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
    throw new VerifyHttpError(HTTP_STATUS.BAD_REQUEST, API_ERROR.BAD_ANSWER);
  }

  if (!validateAnswer(parsed)) {
    throw new VerifyHttpError(HTTP_STATUS.BAD_REQUEST, API_ERROR.BAD_ANSWER);
  }

  return parsed as IVerifyAnswer;
}

/** Uses Fastify's Ajv behavior for the inner JSON text: no coercion, no removal, no unknown fields. */
function createAnswerValidator() {
  const ajv = new Ajv({ removeAdditional: false, coerceTypes: false });
  formatsPlugin.default(ajv);

  return ajv.compile(answerSchema);
}
