import type { ExamPlatform } from '../domain/exam.ts';
import { calculatePulse } from '../libraries/pulse/index.ts';
import type { IPulseConfig, IPulseInput, IPulseLog } from '../libraries/pulse/index.ts';

/** Application pulse evaluation adds platform policy around the pure pulse calculation library. */
export class PulseService {
  private readonly config: IPulseConfig;

  constructor(config: IPulseConfig) {
    this.config = config;
  }

  /** The internal result may contain the real value even when public failure responses hide it. */
  evaluate(input: IPulseInput, platform: ExamPlatform): IPulseLog {
    const calculation = calculatePulse(input, this.config.checks);

    return {
      mode: this.config.mode,
      value: calculation.value,
      passMark: this.passMarkForPlatform(platform),
      checks: calculation.checks,
    };
  }

  /** Platform pass marks keep one deployment free to tune phones differently while retaining a safe default. */
  private passMarkForPlatform(platform: ExamPlatform): number {
    const platformPassMark = this.config.passMark.byPlatform[platform];
    if (platformPassMark !== undefined) {
      return platformPassMark;
    }

    return this.config.passMark.default;
  }
}
