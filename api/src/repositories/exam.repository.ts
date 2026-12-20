import type { ExamPlatform, PlacementOrientation, TiltDirection } from '../domain/exam.ts';
import { ATTEMPT_REFUSAL_REASON, type AttemptRefusalReason } from '../domain/verify.ts';

export type { ExamPlatform, TiltDirection } from '../domain/exam.ts';
export type { AttemptRefusalReason } from '../domain/verify.ts';

export const EXAM_MAX_ATTEMPTS = 3;

export interface IHumanTask {
  tiltDirection: TiltDirection;
  tiltMinDeg: number;
  tiltHoldMs: number;
  placementOrientation: PlacementOrientation;
  buzzPatternMs: number[];
  maxRunMs: number;
}

export interface IExam {
  examGUID: string;
  customerRequestGUID: string;
  platform: ExamPlatform;
  lib: string;
  deviceTask: Buffer;
  humanTask: IHumanTask;
  createdAt: number;
  expiresAt: number;
  attemptsUsed: number;
  attemptInProgress: boolean;
  passed: boolean;
}

export type AttemptStart =
  { started: true; attempt: number } | { started: false; reason: AttemptRefusalReason };

/**
 * Keeps open exams in memory until /v1/verify-exam needs them. One process is enough for now; a shared
 * store (e.g. Redis) can replace this class later without touching the service.
 */
export class ExamRepository {
  private readonly exams = new Map<string, IExam>();

  /** Stores a new exam so verification can later find its device task and human task. */
  save(exam: IExam): void {
    this.exams.set(exam.examGUID, exam);
  }

  /** An expired exam must never be used, even if the cleanup timer hasn't removed it yet. */
  find(examGUID: string): IExam | undefined {
    const exam = this.exams.get(examGUID);
    if (exam === undefined) {
      return undefined;
    }

    if (exam.expiresAt <= Date.now()) {
      this.exams.delete(examGUID);
      return undefined;
    }

    return exam;
  }

  /**
   * Reserves one of the exam's attempts before proof or answer work starts. Failed verification
   * still consumes it, the in-flight flag prevents parallel attempts, and a passed exam cannot
   * be tried again. Persistent storage must save this reservation atomically.
   */
  startAttempt(exam: IExam): AttemptStart {
    if (exam.attemptsUsed >= EXAM_MAX_ATTEMPTS) {
      return { started: false, reason: ATTEMPT_REFUSAL_REASON.NO_ATTEMPTS_LEFT };
    }
    if (exam.attemptInProgress) {
      return { started: false, reason: ATTEMPT_REFUSAL_REASON.ATTEMPT_IN_PROGRESS };
    }
    if (exam.passed) {
      return { started: false, reason: ATTEMPT_REFUSAL_REASON.EXAM_PASSED };
    }

    exam.attemptsUsed++;
    exam.attemptInProgress = true;

    return { started: true, attempt: exam.attemptsUsed };
  }

  /**
   * Releases the in-flight lock even when verification failed, while a pass closes the exam so
   * no one can keep guessing after a success.
   */
  finishAttempt(exam: IExam, passed: boolean): void {
    exam.attemptInProgress = false;
    if (passed) {
      exam.passed = true;
    }
  }

  /** The cap on open exams needs this count; it may still include exams that just expired. */
  count(): number {
    return this.exams.size;
  }

  /** Without this, exams that are never verified would stay in memory forever. */
  deleteExpired(): void {
    const now = Date.now();
    for (const [examGUID, exam] of this.exams) {
      if (exam.expiresAt <= now) {
        this.exams.delete(examGUID);
      }
    }
  }
}
