export type ExamPlatform = 'android' | 'ios' | 'web';
export type TiltDirection = 'left' | 'right' | 'forward' | 'back';

export interface IHumanTask {
  tiltDirection: TiltDirection;
  tiltMinDeg: number;
  tiltHoldMs: number;
  placementOrientation: 'faceDown';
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
}

/**
 * Keeps open exams in memory until /v1/verify needs them. One process is enough for now; a shared
 * store (e.g. Redis) can replace this class later without touching the service.
 */
export class ExamRepository {
  private readonly exams = new Map<string, IExam>();

  /** Stores a new exam so the verify step can later find its device task and human task. */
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
