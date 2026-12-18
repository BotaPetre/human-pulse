import { createPublicKey, verify as verifySignature } from 'node:crypto';
import type { IDeviceProofConfig } from '../../config.ts';
import {
  inspectDeviceProof,
  type IDeviceProofFacts,
} from '../../internal/android-device-proof.bridge.ts';

export type ProofFailureReason =
  'chip-proof-rejected' | 'app-not-ours' | 'device-not-trusted' | 'signature-invalid';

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

export type ProofCheckResult =
  | { status: 'pass'; logFacts: IProofLogFacts }
  | {
      status: 'fail';
      reason: ProofFailureReason;
      detail: string | undefined;
      logFacts: IProofLogFacts;
    }
  | { status: 'unavailable'; detail: string | undefined };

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
    const inspection = await this.inspect(
      this.config,
      input.certificateChain,
      input.deviceTask.toString('base64url'),
    );

    if (!inspection.genuine) {
      if (inspection.reason === 'device-proof-unavailable') {
        return { status: 'unavailable', detail: inspection.detail };
      }

      let detail = inspection.reason;
      if (inspection.detail !== undefined) {
        detail = inspection.detail;
      }

      return {
        status: 'fail',
        reason: 'chip-proof-rejected',
        detail,
        logFacts: emptyLogFacts(),
      };
    }

    const facts = inspection.facts;
    const logFacts = readLogFacts(facts);
    if (!this.appIsOurs(facts)) {
      return { status: 'fail', reason: 'app-not-ours', detail: undefined, logFacts };
    }
    if (!this.deviceIsTrusted(facts)) {
      return { status: 'fail', reason: 'device-not-trusted', detail: undefined, logFacts };
    }
    if (!this.answerSignatureMatches(facts, input)) {
      return {
        status: 'fail',
        reason: 'signature-invalid',
        detail: undefined,
        logFacts,
      };
    }

    return { status: 'pass', logFacts };
  }

  /** The pin stops a genuine Android proof made by another application's signing key. */
  private appIsOurs(facts: IDeviceProofFacts): boolean {
    if (!Array.isArray(facts.appSigningCertSha256)) {
      return false;
    }

    return facts.appSigningCertSha256.some(
      (certificate) => normalizeHexFingerprint(certificate) === this.expectedAppSigningCertSha256,
    );
  }

  /** Hardware backing, verified boot and a locked bootloader together keep software-only emulation out. */
  private deviceIsTrusted(facts: IDeviceProofFacts): boolean {
    const bootIsTrusted = facts.verifiedBootState === 'VERIFIED' && facts.deviceLocked === true;
    const hardwareBacked = ['TRUSTED_ENVIRONMENT', 'STRONG_BOX'].includes(facts.securityLevel);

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
