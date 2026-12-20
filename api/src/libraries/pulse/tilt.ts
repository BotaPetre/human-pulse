import { ANSWER_EVENT, PULSE_CHECK, PULSE_CHECK_RESULT } from './pulse.constants.ts';
import type { IPulseCheckOutput, IPulseInput, ITiltPulseSettings } from './pulse.types.ts';
import { analyzeTiltSeries } from './tilt-analysis.ts';
import { eventTimestampMs } from './pulse-utils.ts';

const MIN_TILT_SAMPLES = 5;

/** The tilt task is the primary human action, so completion and human reaction both affect its points. */
export function checkTilt(input: IPulseInput, settings: ITiltPulseSettings): IPulseCheckOutput {
  const series = input.sensors.rotationVector;
  const promptTimestampMs = eventTimestampMs(input.events, ANSWER_EVENT.TILT_PROMPT_SHOWN);
  if (series === undefined || promptTimestampMs === undefined) {
    return noData();
  }

  const analysis = analyzeTiltSeries(series, input.humanTask, promptTimestampMs, settings);
  if (analysis === undefined || analysis.points.length < MIN_TILT_SAMPLES) {
    return noData();
  }

  let reactionIsHuman = false;
  if (analysis.reactionMs !== undefined) {
    reactionIsHuman =
      analysis.reactionMs >= settings.minReactionMs &&
      analysis.reactionMs <= settings.maxReactionMs;
  }

  const tiltWasReached = analysis.reachTimestampMs !== undefined;
  const tiltEvidencePassed = tiltWasReached && analysis.holdPassed && reactionIsHuman;
  let result: typeof PULSE_CHECK_RESULT.PASS | typeof PULSE_CHECK_RESULT.FAIL =
    PULSE_CHECK_RESULT.FAIL;
  if (tiltEvidencePassed) {
    result = PULSE_CHECK_RESULT.PASS;
  }

  const facts: Record<string, number> = {
    maxTiltDeg: analysis.maxTiltDeg,
    observedHoldMs: analysis.observedHoldMs,
    sampleCount: analysis.points.length,
  };
  if (analysis.reactionMs !== undefined) {
    facts.reactionMs = analysis.reactionMs;
  }

  return { check: PULSE_CHECK.TILT, result, facts };
}

/** Missing sensors or prompt events earn nothing without accusing the user of failing the motion. */
function noData(): IPulseCheckOutput {
  return { check: PULSE_CHECK.TILT, result: PULSE_CHECK_RESULT.NO_DATA, facts: {} };
}
