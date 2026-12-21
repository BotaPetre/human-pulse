import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { loadPulseConfig } from '../src/config.ts';
import type { IHumanTask } from '../src/repositories/exam.repository.ts';
import { checkBuzz } from '../src/libraries/pulse/buzz.ts';
import { checkFaceDown } from '../src/libraries/pulse/face-down.ts';
import { checkGyroAgreesWithTilt } from '../src/libraries/pulse/gyro-agrees-with-tilt.ts';
import { calculatePulse } from '../src/libraries/pulse/calculate-pulse.ts';
import type { IPulseInput } from '../src/libraries/pulse/index.ts';
import { checkSampleTiming } from '../src/libraries/pulse/sample-timing.ts';
import { checkTilt } from '../src/libraries/pulse/tilt.ts';
import { checkTremor } from '../src/libraries/pulse/tremor.ts';
import { createSyntheticRun, type ISyntheticRun } from './pulse-fixtures.ts';

const HUMAN_TASK: IHumanTask = {
  tiltDirection: 'right',
  tiltMinDeg: 25,
  tiltHoldMs: 250,
  placementOrientation: 'faceDown',
  buzzPatternMs: [120, 200, 100, 220, 110],
  maxRunMs: 30_000,
};
const CONFIG = loadPulseConfig({});

/** Every check receives the same pure input shape as the verify service uses. */
function pulseInput(run: ISyntheticRun): IPulseInput {
  return { humanTask: HUMAN_TASK, sensors: run.sensors, events: run.events };
}

/** Tests mutate complete synthetic series rather than building misleading partial arrays inline. */
function truncateSeries(
  series: { timestampsMs: number[]; x: number[]; y: number[]; z: number[] },
  count: number,
): void {
  series.timestampsMs.length = count;
  series.x.length = count;
  series.y.length = count;
  series.z.length = count;
}

/** Event mutation stays explicit because pulse behavior depends on exam-stage timing. */
function eventAt(run: ISyntheticRun, name: string) {
  const event = run.events.find((candidate) => candidate.name === name);
  if (event === undefined) {
    assert.fail(`event missing: ${name}`);
  }

  return event;
}

/** Config tests write complete valid files before applying one controlled invalid change. */
function writePulseConfig(change: (config: Record<string, unknown>) => void): string {
  const directory = mkdtempSync(join(tmpdir(), 'human-pulse-config-'));
  const file = join(directory, 'pulse.json');
  const config = JSON.parse(JSON.stringify(CONFIG)) as Record<string, unknown>;
  change(config);
  writeFileSync(file, JSON.stringify(config));

  return file;
}

/** Config mutation tests fail loudly if the copied shape ever loses an expected section. */
function configSection(config: Record<string, unknown>, section: string): Record<string, unknown> {
  const sections = config.checks as Record<string, Record<string, unknown> | undefined>;
  const value = sections[section];
  if (value === undefined) {
    assert.fail(`config section missing: ${section}`);
  }

  return value;
}

describe('tilt pulse check', () => {
  it('passes a human-like tilt', () => {
    const output = checkTilt(
      pulseInput(createSyntheticRun(HUMAN_TASK, 'human')),
      CONFIG.checks.tilt,
    );

    assert.equal(output.result, 'pass');
    assert.equal(typeof output.facts.maxTiltDeg, 'number');
  });

  it('fails when the requested tilt never happens', () => {
    const run = createSyntheticRun(HUMAN_TASK, 'human');
    const rotationVector = run.sensors.rotationVector;
    if (rotationVector === undefined) {
      assert.fail('rotation vector missing');
    }
    rotationVector.x.fill(0);
    rotationVector.y.fill(0);
    rotationVector.z.fill(0);

    const output = checkTilt(pulseInput(run), CONFIG.checks.tilt);

    assert.equal(output.result, 'fail');
  });

  it('returns no-data when rotation-vector data is missing', () => {
    const run = createSyntheticRun(HUMAN_TASK, 'human', { omitSensors: ['rotationVector'] });

    const output = checkTilt(pulseInput(run), CONFIG.checks.tilt);

    assert.equal(output.result, 'no-data');
  });
});

describe('gyroscope agreement pulse check', () => {
  it('passes when gyroscope integration agrees with orientation', () => {
    const output = checkGyroAgreesWithTilt(
      pulseInput(createSyntheticRun(HUMAN_TASK, 'human')),
      CONFIG.checks.gyroAgreesWithTilt,
    );

    assert.equal(output.result, 'pass');
    const differenceDeg = output.facts.differenceDeg;
    if (differenceDeg === undefined) {
      assert.fail('difference fact missing');
    }
    assert.ok(differenceDeg < CONFIG.checks.gyroAgreesWithTilt.maxDifferenceDeg);
  });

  it('fails when the gyroscope does not show the orientation change', () => {
    const run = createSyntheticRun(HUMAN_TASK, 'human');
    const gyroscope = run.sensors.gyroscope;
    if (gyroscope === undefined) {
      assert.fail('gyroscope missing');
    }
    gyroscope.x.fill(0);
    gyroscope.y.fill(0);
    gyroscope.z.fill(0);

    const output = checkGyroAgreesWithTilt(pulseInput(run), CONFIG.checks.gyroAgreesWithTilt);

    assert.equal(output.result, 'fail');
  });

  it('fails when gyroscope motion has the opposite sign', () => {
    const run = createSyntheticRun(HUMAN_TASK, 'human');
    const gyroscope = run.sensors.gyroscope;
    if (gyroscope === undefined) {
      assert.fail('gyroscope missing');
    }
    for (let index = 0; index < gyroscope.timestampsMs.length; index++) {
      const x = gyroscope.x[index];
      const y = gyroscope.y[index];
      const z = gyroscope.z[index];
      if (x !== undefined) {
        gyroscope.x[index] = -x;
      }
      if (y !== undefined) {
        gyroscope.y[index] = -y;
      }
      if (z !== undefined) {
        gyroscope.z[index] = -z;
      }
    }

    const output = checkGyroAgreesWithTilt(pulseInput(run), CONFIG.checks.gyroAgreesWithTilt);

    assert.equal(output.result, 'fail');
  });

  it('returns no-data when gyroscope data is missing', () => {
    const run = createSyntheticRun(HUMAN_TASK, 'human', { omitSensors: ['gyroscope'] });

    const output = checkGyroAgreesWithTilt(pulseInput(run), CONFIG.checks.gyroAgreesWithTilt);

    assert.equal(output.result, 'no-data');
  });
});

describe('face-down pulse check', () => {
  it('passes a settled face-down placement', () => {
    const output = checkFaceDown(
      pulseInput(createSyntheticRun(HUMAN_TASK, 'human')),
      CONFIG.checks.faceDown,
    );

    assert.equal(output.result, 'pass');
  });

  it('fails when the phone stays upright', () => {
    const run = createSyntheticRun(HUMAN_TASK, 'human');
    const gravity = run.sensors.gravity;
    if (gravity === undefined) {
      assert.fail('gravity missing');
    }
    gravity.x.fill(0);
    gravity.y.fill(0);
    gravity.z.fill(9.8);

    const output = checkFaceDown(pulseInput(run), CONFIG.checks.faceDown);

    assert.equal(output.result, 'fail');
  });

  it('passes placement that begins shortly before the placement prompt', () => {
    const run = createSyntheticRun(HUMAN_TASK, 'human');
    eventAt(run, 'placePromptShown').timestampMs += 900;

    const output = checkFaceDown(pulseInput(run), CONFIG.checks.faceDown);

    assert.equal(output.result, 'pass');
    const relativeMs = output.facts.firstFlatRelativeToPromptMs;
    if (relativeMs === undefined) {
      assert.fail('relative placement fact missing');
    }
    assert.ok(relativeMs < 0);
  });

  it('fails when the phone is flat from the start', () => {
    const run = createSyntheticRun(HUMAN_TASK, 'human');
    const gravity = run.sensors.gravity;
    if (gravity === undefined) {
      assert.fail('gravity missing');
    }
    gravity.x.fill(0);
    gravity.y.fill(0);
    gravity.z.fill(-9.8);

    const output = checkFaceDown(pulseInput(run), CONFIG.checks.faceDown);

    assert.equal(output.result, 'fail');
  });

  it('passes when the user picks the phone up from a table before the exam movement', () => {
    const run = createSyntheticRun(HUMAN_TASK, 'human');
    const gravity = run.sensors.gravity;
    if (gravity === undefined) {
      assert.fail('gravity missing');
    }
    for (let index = 0; index < gravity.timestampsMs.length; index++) {
      const timestampMs = gravity.timestampsMs[index];
      if (timestampMs !== undefined && timestampMs < 500) {
        gravity.x[index] = 0;
        gravity.y[index] = 0;
        gravity.z[index] = -9.8;
      }
    }

    const output = checkFaceDown(pulseInput(run), CONFIG.checks.faceDown);

    assert.equal(output.result, 'pass');
  });

  it('returns no-data when stillness samples do not span the stillness window', () => {
    const run = createSyntheticRun(HUMAN_TASK, 'human');
    const buzzStartedMs = eventAt(run, 'buzzStarted').timestampMs;
    const buzzDurationMs = HUMAN_TASK.buzzPatternMs.reduce((sum, ms) => sum + ms, 0);
    const stillStartMs = buzzStartedMs + buzzDurationMs + CONFIG.checks.faceDown.postBuzzSettleMs;
    const cutoffMs = stillStartMs + 100;
    for (const series of [run.sensors.gravity, run.sensors.gyroscope]) {
      if (series === undefined) {
        assert.fail('motion sensor missing');
      }
      let count = 0;
      while (count < series.timestampsMs.length) {
        const timestampMs = series.timestampsMs[count];
        if (timestampMs !== undefined && timestampMs < cutoffMs) {
          count++;
          continue;
        }
        break;
      }
      truncateSeries(series, count);
    }

    const output = checkFaceDown(pulseInput(run), CONFIG.checks.faceDown);

    assert.equal(output.result, 'no-data');
  });

  it('returns no-data when gravity data is missing', () => {
    const run = createSyntheticRun(HUMAN_TASK, 'human', { omitSensors: ['gravity'] });

    const output = checkFaceDown(pulseInput(run), CONFIG.checks.faceDown);

    assert.equal(output.result, 'no-data');
  });
});

describe('buzz pulse check', () => {
  it('passes acceleration that matches the randomized vibration pattern', () => {
    const output = checkBuzz(
      pulseInput(createSyntheticRun(HUMAN_TASK, 'human')),
      CONFIG.checks.buzz,
    );

    assert.equal(output.result, 'pass');
    const correlation = output.facts.correlation;
    if (correlation === undefined) {
      assert.fail('correlation fact missing');
    }
    assert.ok(correlation >= CONFIG.checks.buzz.minCorrelation);
  });

  it('fails acceleration that follows the inverted pattern', () => {
    const run = createSyntheticRun(HUMAN_TASK, 'human', { buzzMode: 'invert' });

    const output = checkBuzz(pulseInput(run), CONFIG.checks.buzz);

    assert.equal(output.result, 'fail');
  });

  it('fails rather than returning no-data for a flat accelerometer stream', () => {
    const run = createSyntheticRun(HUMAN_TASK, 'human');
    const accelerometer = run.sensors.accelerometer;
    if (accelerometer === undefined) {
      assert.fail('accelerometer missing');
    }
    accelerometer.x.fill(0);
    accelerometer.y.fill(0);
    accelerometer.z.fill(-9.8);

    const output = checkBuzz(pulseInput(run), CONFIG.checks.buzz);

    assert.equal(output.result, 'fail');
    assert.equal(output.facts.correlation, 0);
  });

  it('returns no-data when accelerometer data is missing', () => {
    const run = createSyntheticRun(HUMAN_TASK, 'human', { omitSensors: ['accelerometer'] });

    const output = checkBuzz(pulseInput(run), CONFIG.checks.buzz);

    assert.equal(output.result, 'no-data');
  });
});

describe('tremor pulse check', () => {
  it('passes small high-frequency held-hand motion', () => {
    const output = checkTremor(
      pulseInput(createSyntheticRun(HUMAN_TASK, 'human')),
      CONFIG.checks.tremor,
    );

    assert.equal(output.result, 'pass');
  });

  it('fails perfectly smooth robot motion', () => {
    const output = checkTremor(
      pulseInput(createSyntheticRun(HUMAN_TASK, 'robot')),
      CONFIG.checks.tremor,
    );

    assert.equal(output.result, 'fail');
  });

  it('returns no-data when gyroscope data is missing', () => {
    const run = createSyntheticRun(HUMAN_TASK, 'human', { omitSensors: ['gyroscope'] });

    const output = checkTremor(pulseInput(run), CONFIG.checks.tremor);

    assert.equal(output.result, 'no-data');
  });
});

describe('sample timing pulse check', () => {
  it('passes slightly jittered human phone timing', () => {
    const output = checkSampleTiming(
      pulseInput(createSyntheticRun(HUMAN_TASK, 'human')),
      CONFIG.checks.sampleTiming,
    );

    assert.equal(output.result, 'pass');
  });

  it('fails perfectly constant synthetic timing', () => {
    const output = checkSampleTiming(
      pulseInput(createSyntheticRun(HUMAN_TASK, 'robot')),
      CONFIG.checks.sampleTiming,
    );

    assert.equal(output.result, 'fail');
  });

  it('returns no-data when a supplied sensor has too few samples', () => {
    const run = createSyntheticRun(HUMAN_TASK, 'human');
    const accelerometer = run.sensors.accelerometer;
    if (accelerometer === undefined) {
      assert.fail('accelerometer missing');
    }
    truncateSeries(accelerometer, 5);

    const output = checkSampleTiming(pulseInput(run), CONFIG.checks.sampleTiming);

    assert.equal(output.result, 'no-data');
  });

  it('returns no-data when every sensor is missing', () => {
    const run = createSyntheticRun(HUMAN_TASK, 'human', {
      omitSensors: ['accelerometer', 'gyroscope', 'gravity', 'rotationVector'],
    });

    const output = checkSampleTiming(pulseInput(run), CONFIG.checks.sampleTiming);

    assert.equal(output.result, 'no-data');
  });
});

describe('pulse calculation', () => {
  it('adds every weight for a passing human-like run', () => {
    const result = calculatePulse(
      pulseInput(createSyntheticRun(HUMAN_TASK, 'human')),
      CONFIG.checks,
    );

    assert.equal(result.value, 100);
    assert.deepEqual(
      result.checks.map((check) => check.points),
      [25, 10, 15, 25, 15, 10],
    );
  });

  it('gives no-data zero points without turning it into a failure', () => {
    const run = createSyntheticRun(HUMAN_TASK, 'human', { omitSensors: ['accelerometer'] });

    const result = calculatePulse(pulseInput(run), CONFIG.checks);
    const buzz = result.checks.find((check) => check.check === 'buzz');

    assert.equal(result.value, 75);
    assert.equal(buzz?.result, 'no-data');
    assert.equal(buzz?.points, 0);
  });
});

describe('pulse config loading', () => {
  it('loads the default file with weights totaling 100', () => {
    const config = loadPulseConfig({});
    let weightTotal = 0;
    for (const settings of Object.values(config.checks)) {
      weightTotal += settings.weight;
    }

    assert.equal(config.mode, 'enforce');
    assert.equal(weightTotal, 100);
  });

  it('refuses a missing file', () => {
    assert.throws(
      () => loadPulseConfig({ HP_PULSE_CONFIG_FILE: '/definitely/missing/pulse.json' }),
      /not readable/,
    );
  });

  it('refuses an unknown field', () => {
    const file = writePulseConfig((config) => {
      config.unexpected = true;
    });

    assert.throws(() => loadPulseConfig({ HP_PULSE_CONFIG_FILE: file }), /required shape/);
  });

  it('refuses weights that do not total 100', () => {
    const file = writePulseConfig((config) => {
      const checks = config.checks as { tilt: { weight: number } };
      checks.tilt.weight = 24;
    });

    assert.throws(() => loadPulseConfig({ HP_PULSE_CONFIG_FILE: file }), /must total 100/);
  });

  it('refuses invalid JSON', () => {
    const directory = mkdtempSync(join(tmpdir(), 'human-pulse-config-'));
    const file = join(directory, 'pulse.json');
    writeFileSync(file, '{broken');

    assert.throws(() => loadPulseConfig({ HP_PULSE_CONFIG_FILE: file }), /not valid JSON/);
  });

  it('refuses a missing face-down postBuzzSettleMs', () => {
    const file = writePulseConfig((config) => {
      delete configSection(config, 'faceDown').postBuzzSettleMs;
    });

    assert.throws(() => loadPulseConfig({ HP_PULSE_CONFIG_FILE: file }), /required shape/);
  });

  it('refuses a missing face-down earlyGraceMs', () => {
    const file = writePulseConfig((config) => {
      delete configSection(config, 'faceDown').earlyGraceMs;
    });

    assert.throws(() => loadPulseConfig({ HP_PULSE_CONFIG_FILE: file }), /required shape/);
  });

  it('refuses a missing sample-timing minSamples', () => {
    const file = writePulseConfig((config) => {
      delete configSection(config, 'sampleTiming').minSamples;
    });

    assert.throws(() => loadPulseConfig({ HP_PULSE_CONFIG_FILE: file }), /required shape/);
  });

  it('refuses inverted reaction-time limits', () => {
    const file = writePulseConfig((config) => {
      configSection(config, 'tilt').minReactionMs = 4000;
      configSection(config, 'tilt').maxReactionMs = 3000;
    });

    assert.throws(() => loadPulseConfig({ HP_PULSE_CONFIG_FILE: file }), /inverted ranges/);
  });

  it('refuses overlapping face-down angle limits', () => {
    const file = writePulseConfig((config) => {
      configSection(config, 'faceDown').maxFlatDeg = 20;
      configSection(config, 'faceDown').minStartAngleDeg = 20;
    });

    assert.throws(() => loadPulseConfig({ HP_PULSE_CONFIG_FILE: file }), /inverted ranges/);
  });

  it('refuses inverted tremor window limits', () => {
    const file = writePulseConfig((config) => {
      configSection(config, 'tremor').minWindowMs = 1000;
      configSection(config, 'tremor').maxWindowMs = 500;
    });

    assert.throws(() => loadPulseConfig({ HP_PULSE_CONFIG_FILE: file }), /inverted ranges/);
  });

  it('refuses inverted tremor frequency limits', () => {
    const file = writePulseConfig((config) => {
      configSection(config, 'tremor').tremorLowHz = 13;
      configSection(config, 'tremor').tremorHighHz = 7;
    });

    assert.throws(() => loadPulseConfig({ HP_PULSE_CONFIG_FILE: file }), /inverted ranges/);
  });

  it('refuses inverted sample interval limits', () => {
    const file = writePulseConfig((config) => {
      configSection(config, 'sampleTiming').minIntervalMs = 50;
      configSection(config, 'sampleTiming').maxIntervalMs = 2;
    });

    assert.throws(() => loadPulseConfig({ HP_PULSE_CONFIG_FILE: file }), /inverted ranges/);
  });

  it('refuses inverted sample jitter limits', () => {
    const file = writePulseConfig((config) => {
      configSection(config, 'sampleTiming').minJitterRatio = 0.5;
      configSection(config, 'sampleTiming').maxJitterRatio = 0.0001;
    });

    assert.throws(() => loadPulseConfig({ HP_PULSE_CONFIG_FILE: file }), /inverted ranges/);
  });
});
