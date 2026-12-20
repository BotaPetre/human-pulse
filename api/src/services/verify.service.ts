import { isDeepStrictEqual } from 'node:util';
import {
  API_ERROR,
  EXAM_PLATFORM,
  PLACEMENT_ORIENTATION,
  PROOF_STATUS,
  PULSE_CHECK,
  PULSE_CHECK_RESULT,
  PULSE_MODE,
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
import { calculatePulse } from './pulse/pulse.ts';
import type {
  IAnswerEvent,
  IPulseCalculation,
  IPulseConfig,
  IPulseLog,
  ISensorSeries,
  IVerifyAnswerSensors,
} from './pulse/pulse.types.ts';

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
  humanPulse: number;
  attempt: number;
  attemptsLeft: number;
  reasons: string[];
}

export interface IVerifyCompletion {
  response: IVerifyResponse;
  logFacts: IProofLogFacts;
  proofDetail: string | undefined;
  pulse: IPulseLog | undefined;
}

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
  private readonly pulseConfig: IPulseConfig;

  constructor(repository: ExamRepository, proofChecker: IProofChecker, pulseConfig: IPulseConfig) {
    this.repository = repository;
    this.proofChecker = proofChecker;
    this.pulseConfig = pulseConfig;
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
   * Checks one reserved exam answer: platform support, device proof, chip signature, equality
   * with the stored exam, structural consistency and the human pulse. Attempt reservation and
   * release remain the caller's responsibility.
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
      return this.completion(
        exam,
        attempt,
        VERDICT.FAIL,
        [proofResult.reason],
        proofResult,
        undefined,
      );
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
        undefined,
      );
    }

    const structure = inspectAnswerStructure(answer);
    if (!answerStructureIsValid(structure, exam, Date.now())) {
      return this.completion(
        exam,
        attempt,
        VERDICT.FAIL,
        [VERIFY_FAILURE_REASON.ANSWER_INVALID],
        proofResult,
        undefined,
      );
    }

    const pulseCalculation = calculatePulse(
      { humanTask: exam.humanTask, sensors: answer.sensors, events: answer.events },
      this.pulseConfig.checks,
    );
    const pulse = buildPulseLog(this.pulseConfig, exam, pulseCalculation);
    if (this.pulseConfig.mode === PULSE_MODE.ENFORCE && pulse.value < pulse.passMark) {
      return this.completion(
        exam,
        attempt,
        VERDICT.FAIL,
        pulseFailureReasons(pulseCalculation),
        proofResult,
        pulse,
      );
    }

    return this.completion(exam, attempt, VERDICT.PASS, [], proofResult, pulse);
  }

  /** Builds separate public response and internal log fields so proof details are never inside the object returned to the phone. */
  private completion(
    exam: IExam,
    attempt: number,
    verdict: Verdict,
    reasons: string[],
    proofResult: { logFacts: IProofLogFacts; detail?: string | undefined },
    pulse: IPulseLog | undefined,
  ): IVerifyCompletion {
    let humanPulse = 0;
    if (verdict === VERDICT.PASS && pulse !== undefined) {
      humanPulse = pulse.value;
    }

    return {
      // user-facing data
      response: {
        verdict,
        humanPulse,
        attempt,
        attemptsLeft: EXAM_MAX_ATTEMPTS - exam.attemptsUsed,
        reasons,
      },
      // internal use only
      logFacts: proofResult.logFacts,
      proofDetail: proofResult.detail,
      pulse,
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

/** Platform pass marks keep one deployment free to tune phones differently while retaining a safe default. */
function passMarkForPlatform(config: IPulseConfig, exam: IExam): number {
  const platformPassMark = config.passMark.byPlatform[exam.platform];
  if (platformPassMark !== undefined) {
    return platformPassMark;
  }

  return config.passMark.default;
}

/** Internal logs may contain the real pulse and derived numbers, unlike the anti-oracle public failure response. */
function buildPulseLog(
  config: IPulseConfig,
  exam: IExam,
  calculation: IPulseCalculation,
): IPulseLog {
  return {
    mode: config.mode,
    value: calculation.value,
    passMark: passMarkForPlatform(config, exam),
    checks: calculation.checks,
  };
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

/** Server elapsed time bounds what a phone could have recorded between exam creation and verification. */
function answerStructureIsValid(
  inspection: IAnswerStructureInspection,
  exam: IExam,
  nowMs: number,
): boolean {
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

/** Coarse reasons expose only failed evidence; missing data earns no points without becoming an accusation. */
function pulseFailureReasons(calculation: IPulseCalculation): string[] {
  const reasons: string[] = [];
  for (const check of calculation.checks) {
    if (check.result !== PULSE_CHECK_RESULT.FAIL) {
      continue;
    }

    let reason: string = VERIFY_FAILURE_REASON.MOTION_NOT_HUMAN;
    if (check.check === PULSE_CHECK.TILT) {
      reason = VERIFY_FAILURE_REASON.TILT_NOT_DONE;
    }
    if (check.check === PULSE_CHECK.FACE_DOWN) {
      reason = VERIFY_FAILURE_REASON.NOT_PLACED_FACE_DOWN;
    }
    if (!reasons.includes(reason)) {
      reasons.push(reason);
    }
  }

  return reasons;
}
