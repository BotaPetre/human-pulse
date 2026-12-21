/*
 * The bridge from the api to the small Kotlin app in device-proof/android/, which checks an Android
 * phone's chip proof. That app is internal: only the api can reach it, never the internet.
 */
import type { IDeviceProofConfig } from '../config.ts';
import { ERROR_MESSAGE } from '../error-messages.ts';
import { API_ERROR } from '../domain/api-error.ts';
import type { DeviceSecurityLevel, VerifiedBootState } from '../domain/proof.ts';

export interface IDeviceProofApp {
  name: string;
  version: number;
}

/** What the phone's chip vouched for, as reported by android-device-proof. The api decides what to accept. */
export interface IDeviceProofFacts {
  securityLevel: DeviceSecurityLevel;
  deviceLocked: boolean;
  verifiedBootState: VerifiedBootState;
  verifiedBootKey?: string;
  verifiedBootHash?: string;
  apps: IDeviceProofApp[];
  appSigningCertSha256: string[];
  brand?: string;
  device?: string;
  product?: string;
  manufacturer?: string;
  model?: string;
  osVersion?: number;
  osPatchLevel?: string;
  vendorPatchLevel?: string;
  bootPatchLevel?: string;
  // The key the chip made for this exam (base64 SubjectPublicKeyInfo); checks the run's signature
  publicKey: string;
}

export type DeviceProofInspection =
  { genuine: true; facts: IDeviceProofFacts } | { genuine: false; reason: string; detail?: string };

const UNAVAILABLE_REASON = API_ERROR.DEVICE_PROOF_UNAVAILABLE;

/**
 * The api's only way to ask the Kotlin android-device-proof app whether a phone's chip proof is genuine.
 * If the service is slow, down or answers something unexpected, the phone counts as rejected: no
 * chip proof, no token.
 */
export async function inspectDeviceProof(
  config: IDeviceProofConfig,
  certChain: string[],
  challenge: string,
): Promise<DeviceProofInspection> {
  try {
    const response = await fetch(new URL('/inspect', config.url), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ certChain, challenge }),
      signal: AbortSignal.timeout(config.timeoutMs),
    });

    if (!response.ok) {
      return { genuine: false, reason: UNAVAILABLE_REASON, detail: `HTTP ${response.status}` };
    }

    return readInspection(await response.json());
  } catch (error) {
    return { genuine: false, reason: UNAVAILABLE_REASON, detail: String(error) };
  }
}

/**
 * Even from our own service, only an answer that clearly says "genuine" with facts counts as
 * genuine; anything else falls back to rejected.
 */
function readInspection(body: unknown): DeviceProofInspection {
  const inspection = body as Partial<{
    genuine: boolean;
    facts: IDeviceProofFacts;
    reason: string;
  }>;
  const isGenuine = inspection.genuine === true && typeof inspection.facts === 'object';
  if (isGenuine) {
    return body as DeviceProofInspection;
  }

  const hasReason = typeof inspection.reason === 'string';
  if (inspection.genuine === false && hasReason) {
    return body as DeviceProofInspection;
  }

  return {
    genuine: false,
    reason: UNAVAILABLE_REASON,
    detail: ERROR_MESSAGE.UNEXPECTED_DEVICE_PROOF_ANSWER,
  };
}
