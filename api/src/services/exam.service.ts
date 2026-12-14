import { randomBytes, randomInt } from 'node:crypto';
import type { IExamConfig } from '../config.ts';
import type {
  ExamPlatform,
  ExamRepository,
  IExam,
  IExamTask,
  TiltDirection,
} from '../repositories/exam.repository.ts';

export const EXAM_TTL_MS = 180_000;
export const EXAM_MAX_ATTEMPTS = 3;

const EXAM_ID_BYTES = 16;
const CHALLENGE_BYTES = 32;
const TILT_DIRECTIONS: TiltDirection[] = ['left', 'right', 'forward', 'back'];
const TASK_MAX_RUN_MS = 30_000;

export interface IExamRequest {
  requestId: string;
  platform: ExamPlatform;
  lib: string | undefined;
}

/** Thrown when too many exams are open, so the controller can answer 503 instead of 500. */
export class TooManyOpenExamsError extends Error {
  constructor() {
    super('too many open exams');
  }
}

/**
 * Starts an exam: a fresh challenge for the phone's chip key and a random task, so a recording of
 * an earlier run can't be replayed.
 */
export class ExamService {
  private readonly repository: ExamRepository;
  private readonly config: IExamConfig;

  constructor(repository: ExamRepository, config: IExamConfig) {
    this.repository = repository;
    this.config = config;
  }

  /** Creating an exam is open to anyone, so it refuses once memory holds too many open ones. */
  createExam(request: IExamRequest): IExam {
    if (this.repository.count() >= this.config.maxOpenExams) {
      this.repository.deleteExpired();
    }
    if (this.repository.count() >= this.config.maxOpenExams) {
      throw new TooManyOpenExamsError();
    }

    const now = Date.now();
    const exam: IExam = {
      examId: randomBytes(EXAM_ID_BYTES).toString('base64url'),
      requestId: request.requestId,
      platform: request.platform,
      lib: request.lib,
      challenge: randomBytes(CHALLENGE_BYTES),
      task: createTask(),
      createdAt: now,
      expiresAt: now + EXAM_TTL_MS,
      attemptsUsed: 0,
    };
    this.repository.save(exam);

    return exam;
  }
}

/**
 * Random task values (same ranges as the PoC) mean a bot can't prepare one fixed motion or
 * vibration recording in advance.
 */
function createTask(): IExamTask {
  const tiltDirection = TILT_DIRECTIONS[randomInt(TILT_DIRECTIONS.length)] ?? 'left';

  return {
    version: 2,
    tiltDirection,
    tiltMinDeg: randomBetween(22, 30),
    tiltHoldMs: randomBetween(220, 350),
    placementOrientation: 'faceDown',
    buzzPatternMs: createBuzzPattern(),
    maxRunMs: TASK_MAX_RUN_MS,
  };
}

/**
 * The phone vibrates in this on/off pattern while lying face down; the server later looks for the
 * same pattern in the sensor data, so it has to be unpredictable.
 */
function createBuzzPattern(): number[] {
  const pulseCount = randomBetween(4, 5);
  const pattern: number[] = [];
  for (let pulse = 0; pulse < pulseCount; pulse++) {
    pattern.push(randomBetween(70, 170));
    const isLastPulse = pulse === pulseCount - 1;
    if (!isLastPulse) {
      pattern.push(randomBetween(180, 320));
    }
  }

  return pattern;
}

/** Task values must be unguessable, so they come from crypto rather than Math.random. */
function randomBetween(min: number, max: number): number {
  return randomInt(min, max + 1);
}
