import { createPublicKey, verify as verifySignature } from 'node:crypto';
import { API_ERROR } from '../../domain/api-error.ts';
import {
  DEVICE_SECURITY_LEVEL,
  PROOF_FAILURE_REASON,
  PROOF_STATUS,
  VERIFIED_BOOT_STATE,
  type ProofFailureReason,
} from '../../domain/proof.ts';
import type { IDeviceProofConfig } from '../../config.ts';
import {
  inspectDeviceProof,
  type DeviceProofInspection,
  type IDeviceProofFacts,
} from '../../internal/android-device-proof.bridge.ts';

export interface IProofCheckInput {
  certificateChain: string[];
  signature: string;
  answerBytes: Buffer;
  deviceTask: Buffer;
}

export interface IProofLogFacts {
  deviceModel: string | undefined;
  securityLevel: string | undefined;
}

export type DeviceProofInspector = typeof inspectDeviceProof;

export interface IProofPassResult {
  status: typeof PROOF_STATUS.PASS;
  logFacts: IProofLogFacts;
}

export interface IProofFailResult {
  status: typeof PROOF_STATUS.FAIL;
  reason: ProofFailureReason;
  detail: string | undefined;
  logFacts: IProofLogFacts;
}

export interface IProofUnavailableResult {
  status: typeof PROOF_STATUS.UNAVAILABLE;
  detail: string | undefined;
}

export type ProofCheckResult = IProofPassResult | IProofFailResult | IProofUnavailableResult;

type RejectedDeviceProofInspection = Extract<DeviceProofInspection, { genuine: false }>;

/**
 * Lets the verify service use Android now and iOS/web checkers later without changing its check order.
 */
export interface IProofChecker {
  check(input: IProofCheckInput): Promise<ProofCheckResult>;
}

/**
 * Applies HumanPulse's acceptance rules after the Kotlin service establishes that a chip proof is
 * genuine; a genuine proof from the wrong app or an untrusted device still fails.
 */
export class AndroidProofChecker implements IProofChecker {
  private readonly config: IDeviceProofConfig;
  private readonly expectedAppSigningCertSha256: string;
  private readonly inspect: DeviceProofInspector;

  /** The inspector is injectable so tests can supply synthetic chip facts without a real phone. */
  constructor(
    config: IDeviceProofConfig,
    expectedAppSigningCertSha256: string,
    inspector?: DeviceProofInspector,
  ) {
    this.config = config;
    this.expectedAppSigningCertSha256 = normalizeHexFingerprint(expectedAppSigningCertSha256);
    this.inspect = inspectDeviceProof;
    if (inspector !== undefined) {
      this.inspect = inspector;
    }
  }

  /** Checks the attestation first, then device trust facts, and only then spends time on the run signature. */
  async check(input: IProofCheckInput): Promise<ProofCheckResult> {
    const inspection = await this.inspectChipProof(input);

    if (!inspection.genuine) {
      return this.rejectedInspectionResult(inspection);
    }

    return this.checkGenuineProofFacts(inspection.facts, input);
  }

  /** Sends this exam's device task as the attestation challenge so the proof belongs to this run. */
  private inspectChipProof(input: IProofCheckInput): Promise<DeviceProofInspection> {
    return this.inspect(
      this.config,
      input.certificateChain,
      input.deviceTask.toString('base64url'),
    );
  }

  /** Converts Kotlin rejection details into either an unavailable result or a public chip-proof failure. */
  private rejectedInspectionResult(inspection: RejectedDeviceProofInspection): ProofCheckResult {
    if (inspection.reason === API_ERROR.DEVICE_PROOF_UNAVAILABLE) {
      return { status: PROOF_STATUS.UNAVAILABLE, detail: inspection.detail };
    }

    let detail = inspection.reason;
    if (inspection.detail !== undefined) {
      detail = inspection.detail;
    }

    return this.proofFailure(PROOF_FAILURE_REASON.CHIP_PROOF_REJECTED, emptyLogFacts(), detail);
  }

  /** Applies HumanPulse's app, device and run-signature rules after the chip proof itself is genuine. */
  private checkGenuineProofFacts(
    facts: IDeviceProofFacts,
    input: IProofCheckInput,
  ): ProofCheckResult {
    const logFacts = readLogFacts(facts);
    if (!this.appIsOurs(facts)) {
      return this.proofFailure(PROOF_FAILURE_REASON.APP_NOT_OURS, logFacts, undefined);
    }
    if (!this.deviceIsTrusted(facts)) {
      return this.proofFailure(PROOF_FAILURE_REASON.DEVICE_NOT_TRUSTED, logFacts, undefined);
    }
    if (!this.answerSignatureMatches(facts, input)) {
      return this.proofFailure(PROOF_FAILURE_REASON.SIGNATURE_INVALID, logFacts, undefined);
    }

    return { status: PROOF_STATUS.PASS, logFacts };
  }

  /** Builds every proof failure in one shape so callers always receive a reason and safe log facts. */
  private proofFailure(
    reason: ProofFailureReason,
    logFacts: IProofLogFacts,
    detail: string | undefined,
  ): IProofFailResult {
    return { status: PROOF_STATUS.FAIL, reason, detail, logFacts };
  }

  /**
   * A genuine phone can still run an attacker's differently signed app. Accept the proof only
   * when one reported app-signing certificate matches our configured release-certificate pin;
   * several reported certificates are allowed for signing-key rotation.
   */
  private appIsOurs(facts: IDeviceProofFacts): boolean {
    if (!Array.isArray(facts.appSigningCertSha256)) {
      return false;
    }

    const reportedCertificates = facts.appSigningCertSha256.map(normalizeHexFingerprint);
    return reportedCertificates.includes(this.expectedAppSigningCertSha256);
  }

  /** Hardware backing, verified boot and a locked bootloader together keep software-only emulation out. */
  private deviceIsTrusted(facts: IDeviceProofFacts): boolean {
    const bootIsTrusted =
      facts.verifiedBootState === VERIFIED_BOOT_STATE.VERIFIED && facts.deviceLocked === true;
    const hardwareBacked =
      facts.securityLevel === DEVICE_SECURITY_LEVEL.TRUSTED_ENVIRONMENT ||
      facts.securityLevel === DEVICE_SECURITY_LEVEL.STRONG_BOX;

    return bootIsTrusted && hardwareBacked;
  }

  /** The chip key signs the answer byte for byte, proving the sensor answer belongs to the attested run. */
  private answerSignatureMatches(facts: IDeviceProofFacts, input: IProofCheckInput): boolean {
    try {
      const publicKey = createPublicKey({
        key: Buffer.from(facts.publicKey, 'base64'),
        format: 'der',
        type: 'spki',
      });

      return verifySignature(
        'sha256',
        input.answerBytes,
        publicKey,
        Buffer.from(input.signature, 'base64'),
      );
    } catch {
      return false;
    }
  }
}

/** Fingerprints arrive in both plain and colon-separated hexadecimal, so comparison uses one canonical form. */
function normalizeHexFingerprint(value: string): string {
  if (typeof value !== 'string') {
    return '';
  }

  return value.toLowerCase().replaceAll(':', '');
}

/** Keeps only fields the logging rules allow, never certificates, signatures or sensor data. */
function readLogFacts(facts: IDeviceProofFacts): IProofLogFacts {
  return { deviceModel: facts.model, securityLevel: facts.securityLevel };
}

/** A rejected chip proof has no trustworthy device facts, so logging starts empty. */
function emptyLogFacts(): IProofLogFacts {
  return { deviceModel: undefined, securityLevel: undefined };
}
