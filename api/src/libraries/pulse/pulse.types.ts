import type { ExamPlatform } from '../../domain/exam.ts';
import type { PulseCheckName, PulseCheckResult, PulseMode } from './pulse.constants.ts';
import type { IHumanTask } from '../../repositories/exam.repository.ts';

export interface ISensorSeries {
  timestampsMs: number[];
  x: number[];
  y: number[];
  z: number[];
}

export interface IAnswerEvent {
  name: string;
  timestampMs: number;
}

export interface IVerifyAnswerSensors {
  accelerometer?: ISensorSeries;
  gyroscope?: ISensorSeries;
  gravity?: ISensorSeries;
  rotationVector?: ISensorSeries;
}

export interface IPulseInput {
  humanTask: IHumanTask;
  sensors: IVerifyAnswerSensors;
  events: IAnswerEvent[];
}

export interface IPulseCheckOutput {
  check: PulseCheckName;
  result: PulseCheckResult;
  facts: Record<string, number>;
}

export interface IPulseCheckLog extends IPulseCheckOutput {
  points: number;
}

export interface IPulseCalculation {
  value: number;
  checks: IPulseCheckLog[];
}

export interface IPulseLog {
  mode: PulseMode;
  value: number;
  passMark: number;
  checks: IPulseCheckLog[];
}

export interface ITiltPulseSettings {
  weight: number;
  minReactionMs: number;
  maxReactionMs: number;
  motionStartDeg: number;
  holdToleranceDeg: number;
  maxHoldGapMs: number;
}

export interface IGyroAgreesWithTiltPulseSettings {
  weight: number;
  maxDifferenceDeg: number;
}

export interface IFaceDownPulseSettings {
  weight: number;
  maxStillMotion: number;
  maxFlatDeg: number;
  minStartAngleDeg: number;
  stillWindowMs: number;
  postBuzzSettleMs: number;
  earlyGraceMs: number;
}

export interface IBuzzPulseSettings {
  weight: number;
  minCorrelation: number;
  maxLagMs: number;
  lagStepMs: number;
  leadMs: number;
  afterMs: number;
}

export interface ITremorPulseSettings {
  weight: number;
  minBandRatio: number;
  minWindowMs: number;
  maxWindowMs: number;
  minSamples: number;
  tremorLowHz: number;
  tremorHighHz: number;
  totalLowHz: number;
  totalHighHz: number;
}

export interface ISampleTimingPulseSettings {
  weight: number;
  minIntervalMs: number;
  maxIntervalMs: number;
  minSamples: number;
  minJitterRatio: number;
  maxJitterRatio: number;
}

export interface IPulseCheckSettings {
  tilt: ITiltPulseSettings;
  gyroAgreesWithTilt: IGyroAgreesWithTiltPulseSettings;
  faceDown: IFaceDownPulseSettings;
  buzz: IBuzzPulseSettings;
  tremor: ITremorPulseSettings;
  sampleTiming: ISampleTimingPulseSettings;
}

export interface IPulsePassMark {
  default: number;
  byPlatform: Partial<Record<ExamPlatform, number>>;
}

export interface IPulseConfig {
  mode: PulseMode;
  passMark: IPulsePassMark;
  checks: IPulseCheckSettings;
}
