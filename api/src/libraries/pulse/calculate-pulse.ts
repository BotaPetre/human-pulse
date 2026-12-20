import { PULSE_CHECK_RESULT } from './pulse.constants.ts';
import { checkBuzz } from './buzz.ts';
import { checkFaceDown } from './face-down.ts';
import { checkGyroAgreesWithTilt } from './gyro-agrees-with-tilt.ts';
import type { IPulseCalculation, IPulseCheckSettings, IPulseInput } from './pulse.types.ts';
import { checkSampleTiming } from './sample-timing.ts';
import { checkTilt } from './tilt.ts';
import { checkTremor } from './tremor.ts';

/** Independent evidence keeps the pulse explainable: each passed check contributes only its configured weight. */
export function calculatePulse(
  input: IPulseInput,
  settings: IPulseCheckSettings,
): IPulseCalculation {
  const checks = [
    { output: checkTilt(input, settings.tilt), weight: settings.tilt.weight },
    {
      output: checkGyroAgreesWithTilt(input, settings.gyroAgreesWithTilt),
      weight: settings.gyroAgreesWithTilt.weight,
    },
    { output: checkFaceDown(input, settings.faceDown), weight: settings.faceDown.weight },
    { output: checkBuzz(input, settings.buzz), weight: settings.buzz.weight },
    { output: checkTremor(input, settings.tremor), weight: settings.tremor.weight },
    {
      output: checkSampleTiming(input, settings.sampleTiming),
      weight: settings.sampleTiming.weight,
    },
  ];

  let value = 0;
  const logChecks = checks.map(({ output, weight }) => {
    let points = 0;
    if (output.result === PULSE_CHECK_RESULT.PASS) {
      points = weight;
      value += weight;
    }

    return {
      check: output.check,
      result: output.result,
      points,
      facts: output.facts,
    };
  });

  return { value, checks: logChecks };
}
