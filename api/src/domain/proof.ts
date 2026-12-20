export const DEVICE_SECURITY_LEVEL = {
  SOFTWARE: 'SOFTWARE',
  TRUSTED_ENVIRONMENT: 'TRUSTED_ENVIRONMENT',
  STRONG_BOX: 'STRONG_BOX',
} as const;
export type DeviceSecurityLevel =
  (typeof DEVICE_SECURITY_LEVEL)[keyof typeof DEVICE_SECURITY_LEVEL];

export const VERIFIED_BOOT_STATE = {
  VERIFIED: 'VERIFIED',
  SELF_SIGNED: 'SELF_SIGNED',
  UNVERIFIED: 'UNVERIFIED',
  FAILED: 'FAILED',
} as const;
export type VerifiedBootState = (typeof VERIFIED_BOOT_STATE)[keyof typeof VERIFIED_BOOT_STATE];

export const PROOF_STATUS = {
  PASS: 'pass',
  FAIL: 'fail',
  UNAVAILABLE: 'unavailable',
} as const;
export type ProofStatus = (typeof PROOF_STATUS)[keyof typeof PROOF_STATUS];

export const PROOF_FAILURE_REASON = {
  CHIP_PROOF_REJECTED: 'chip-proof-rejected',
  APP_NOT_OURS: 'app-not-ours',
  DEVICE_NOT_TRUSTED: 'device-not-trusted',
  SIGNATURE_INVALID: 'signature-invalid',
} as const;
export type ProofFailureReason = (typeof PROOF_FAILURE_REASON)[keyof typeof PROOF_FAILURE_REASON];
