import { isDeepStrictEqual } from 'node:util';
import { API_ERROR } from '../domain/api-error.ts';
import { EXAM_PLATFORM } from '../domain/exam.ts';
import { PROOF_STATUS } from '../domain/proof.ts';
import { VERDICT, VERIFY_FAILURE_REASON, type Verdict } from '../domain/verify.ts';
import { HTTP_STATUS } from '../http-status.ts';
import {
  PULSE_CHECK,
  PULSE_CHECK_RESULT,
  PULSE_MODE,
  type IPulseLog,
} from '../libraries/pulse/index.ts';
import {
  EXAM_MAX_ATTEMPTS,
  type ExamRepository,
  type IExam,
} from '../repositories/exam.repository.ts';
import type { IProofChecker, IProofLogFacts } from './proof/android.proof.ts';
import type { PulseService } from './pulse.service.ts';
import { isAnswerStructureValid, parseVerifyAnswer, type IVerifyAnswer } from './verify-answer.ts';

export type { IVerifyAnswer };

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

/**
 * Runs verification in the safety order the api promises: cheap exam state first, device proof before
 * signature parsing, and the untrusted JSON answer only after its signature is valid.
 */
export class VerifyService {
  private readonly repository: ExamRepository;
  private readonly proofChecker: IProofChecker;
  private readonly pulseService: PulseService;

  constructor(repository: ExamRepository, proofChecker: IProofChecker, pulseService: PulseService) {
    this.repository = repository;
    this.proofChecker = proofChecker;
    this.pulseService = pulseService;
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

    const answer = parseVerifyAnswer(request.answer);
    if (answer === undefined) {
      throw new VerifyHttpError(HTTP_STATUS.BAD_REQUEST, API_ERROR.BAD_ANSWER);
    }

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

    if (!isAnswerStructureValid(answer, exam, Date.now())) {
      return this.completion(
        exam,
        attempt,
        VERDICT.FAIL,
        [VERIFY_FAILURE_REASON.ANSWER_INVALID],
        proofResult,
        undefined,
      );
    }

    const pulse = this.pulseService.evaluate(
      { humanTask: exam.humanTask, sensors: answer.sensors, events: answer.events },
      exam.platform,
    );
    if (pulse.mode === PULSE_MODE.ENFORCE && pulse.value < pulse.passMark) {
      return this.completion(
        exam,
        attempt,
        VERDICT.FAIL,
        pulseFailureReasons(pulse),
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

/** Coarse reasons expose only failed evidence; missing data earns no points without becoming an accusation. */
function pulseFailureReasons(pulse: IPulseLog): string[] {
  const reasons: string[] = [];
  for (const check of pulse.checks) {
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
