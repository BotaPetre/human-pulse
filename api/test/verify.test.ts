import assert from 'node:assert/strict';
import { generateKeyPairSync, sign as signBytes } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import { afterEach, beforeEach, describe, it, mock } from 'node:test';
import type { FastifyInstance } from 'fastify';
import type { IAppConfig } from '../src/app.ts';
import { loadPulseConfig } from '../src/config.ts';
import type { IDeviceProofFacts } from '../src/internal/android-device-proof.bridge.ts';
import type { IHumanTask } from '../src/repositories/exam.repository.ts';
import {
  AndroidProofChecker,
  type DeviceProofInspector,
} from '../src/services/proof/android.proof.ts';
import {
  createTestAppWithOptions,
  postExam,
  TEST_ANDROID_APP_SIGNING_CERT_SHA256,
  VALID_CUSTOMER_REQUEST_GUID,
} from './helpers.ts';
import { createSyntheticRun, syntheticAnswerBody } from './pulse-fixtures.ts';

const START_MS = 1_800_000_000_000;
const BODY_LIMIT_BYTES = 2 * 1024 * 1024;
const SENSOR_SAMPLE_LIMIT = 4096;
const CERTIFICATE_CHAIN = [
  Buffer.from('synthetic leaf certificate').toString('base64'),
  Buffer.from('synthetic intermediate certificate').toString('base64'),
];
const OTHER_EXAM_GUID = '11111111-2222-4333-8444-555555555555';

const keyPair = generateKeyPairSync('ec', { namedCurve: 'P-256' });
const publicKeySpkiBase64 = Buffer.from(
  keyPair.publicKey.export({ format: 'der', type: 'spki' }),
).toString('base64');

beforeEach(() => {
  mock.timers.enable({ apis: ['Date'], now: START_MS });
});

afterEach(() => {
  mock.timers.reset();
});

function deviceFacts(overrides: Partial<IDeviceProofFacts> = {}): IDeviceProofFacts {
  return {
    securityLevel: 'TRUSTED_ENVIRONMENT',
    deviceLocked: true,
    verifiedBootState: 'VERIFIED',
    apps: [],
    appSigningCertSha256: [TEST_ANDROID_APP_SIGNING_CERT_SHA256],
    publicKey: publicKeySpkiBase64,
    model: 'Synthetic Pixel',
    ...overrides,
  };
}

function genuineInspector(overrides: Partial<IDeviceProofFacts> = {}): DeviceProofInspector {
  return async () => ({ genuine: true, facts: deviceFacts(overrides) });
}

function rejectedInspector(): DeviceProofInspector {
  return async () => ({ genuine: false, reason: 'chain-rejected', detail: 'synthetic rejection' });
}

function createVerifyApp(
  inspector: DeviceProofInspector,
  verifyOverrides: { rateLimitPerMinute?: number; answerMaxBytes?: number } = {},
  bodyLimitBytes = BODY_LIMIT_BYTES,
  pulse?: IAppConfig['pulse'],
) {
  const proofChecker = new AndroidProofChecker(
    { url: 'http://127.0.0.1:8788', timeoutMs: 100 },
    TEST_ANDROID_APP_SIGNING_CERT_SHA256,
    inspector,
  );

  return createTestAppWithOptions({
    proofChecker,
    verify: verifyOverrides,
    bodyLimitBytes,
    pulse,
  });
}

async function createExam(app: FastifyInstance, platform: 'android' | 'ios' | 'web' = 'android') {
  const response = await postExam(app, {
    customerRequestGUID: VALID_CUSTOMER_REQUEST_GUID,
    platform,
    lib: 'android/test',
  });
  assert.equal(response.statusCode, 200);
  mock.timers.tick(3_000);

  return response.json();
}

function answerText(exam: { examGUID: string; humanTask: unknown }): string {
  return JSON.stringify({
    examGUID: exam.examGUID,
    humanTask: exam.humanTask,
    sensors: {
      accelerometer: {
        timestampsMs: [0, 20, 41, 63, 83, 104, 126, 146, 167, 189],
        x: [0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8, 0.9, 1.0],
        y: [1.1, 1.2, 1.3, 1.4, 1.5, 1.6, 1.7, 1.8, 1.9, 2.0],
        z: [9.7, 9.8, 9.9, 10.0, 10.1, 10.2, 10.3, 10.4, 10.5, 10.6],
      },
      gyroscope: {
        timestampsMs: [0, 20, 41, 63, 83, 104, 126, 146, 167, 189],
        x: [0.01, 0.02, 0.03, 0.04, 0.05, 0.06, 0.07, 0.08, 0.09, 0.1],
        y: [0.01, 0.02, 0.03, 0.04, 0.05, 0.06, 0.07, 0.08, 0.09, 0.1],
        z: [0.01, 0.02, 0.03, 0.04, 0.05, 0.06, 0.07, 0.08, 0.09, 0.1],
      },
    },
    events: [
      { name: 'run-started', timestampMs: 0 },
      { name: 'placed-face-down', timestampMs: 250 },
    ],
  });
}

function signAnswer(answer: string): string {
  return signBytes('sha256', Buffer.from(answer, 'utf8'), keyPair.privateKey).toString('base64');
}

function verifyBody(exam: { examGUID: string }, answer: string, signature = signAnswer(answer)) {
  return {
    examGUID: exam.examGUID,
    proof: {
      certificateChain: CERTIFICATE_CHAIN,
      signature,
    },
    answer,
  };
}

function postVerify(
  app: FastifyInstance,
  body: unknown,
  remoteAddress = '203.0.113.1',
  headers: Record<string, string> = {},
) {
  return app.inject({
    method: 'POST',
    url: '/v1/verify-exam',
    payload: body as object,
    remoteAddress,
    headers,
  });
}

function postVerifyGzip(app: FastifyInstance, body: unknown, remoteAddress = '203.0.113.1') {
  return app.inject({
    method: 'POST',
    url: '/v1/verify-exam',
    payload: gzipSync(JSON.stringify(body)),
    remoteAddress,
    headers: { 'content-type': 'application/json', 'content-encoding': 'gzip' },
  });
}

type SyntheticAnswerObject = ReturnType<typeof syntheticAnswerBody>;

/** Integration answers use the same synthetic physical evidence as the pure pulse tests. */
function syntheticAnswerText(
  exam: { examGUID: string; humanTask: IHumanTask },
  kind: 'human' | 'robot',
  mutate?: (answer: SyntheticAnswerObject) => void,
): string {
  const run = createSyntheticRun(exam.humanTask, kind);
  const answer = syntheticAnswerBody(exam, run);
  if (mutate !== undefined) {
    mutate(answer);
  }

  return JSON.stringify(answer);
}

/** Mutation helpers fail fast if the generated answer shape changes. */
function accelerometerOf(answer: SyntheticAnswerObject) {
  const accelerometer = answer.sensors.accelerometer;
  if (accelerometer === undefined) {
    assert.fail('accelerometer missing');
  }

  return accelerometer;
}

/** Flat sensor values are deliberate failing evidence, not missing evidence. */
function flattenAccelerometer(answer: SyntheticAnswerObject): void {
  const accelerometer = accelerometerOf(answer);
  accelerometer.x.fill(0);
  accelerometer.y.fill(0);
  accelerometer.z.fill(-9.8);
}

/** The exact byte string is signed after all mutations, so proof verification still passes. */
function signedSyntheticVerifyBody(
  exam: { examGUID: string; humanTask: IHumanTask },
  kind: 'human' | 'robot',
  mutate?: (answer: SyntheticAnswerObject) => void,
) {
  const answer = syntheticAnswerText(exam, kind, mutate);

  return verifyBody(exam, answer);
}

describe('POST /v1/verify-exam', () => {
  it('passes a correctly signed plain answer', async () => {
    const app = createVerifyApp(genuineInspector());
    const exam = await createExam(app);
    const answer = answerText(exam);

    const response = await postVerify(app, verifyBody(exam, answer));

    assert.equal(response.statusCode, 200);
    assert.deepEqual(response.json(), {
      verdict: 'pass',
      humanPulse: 10,
      attempt: 1,
      attemptsLeft: 2,
      reasons: [],
    });
    await app.close();
  });

  it('passes enforce mode with humanPulse 100 for a complete human-like answer', async () => {
    const app = createVerifyApp(genuineInspector(), {}, BODY_LIMIT_BYTES, loadPulseConfig({}));
    const exam = await createExam(app);
    mock.timers.tick(10_000);

    const response = await postVerify(app, signedSyntheticVerifyBody(exam, 'human'));

    assert.equal(response.statusCode, 200);
    assert.deepEqual(response.json(), {
      verdict: 'pass',
      humanPulse: 100,
      attempt: 1,
      attemptsLeft: 2,
      reasons: [],
    });
    await app.close();
  });

  it('fails enforce mode with humanPulse 0 and coarse reasons for a robot-like answer', async () => {
    const app = createVerifyApp(genuineInspector(), {}, BODY_LIMIT_BYTES, loadPulseConfig({}));
    const exam = await createExam(app);
    mock.timers.tick(10_000);

    const response = await postVerify(app, signedSyntheticVerifyBody(exam, 'robot'));

    assert.equal(response.statusCode, 200);
    assert.deepEqual(response.json(), {
      verdict: 'fail',
      humanPulse: 0,
      attempt: 1,
      attemptsLeft: 2,
      reasons: ['motion-not-human'],
    });
    await app.close();
  });

  it('returns the real robot-like pulse in shadow mode without enforcing it', async () => {
    const pulse = loadPulseConfig({});
    pulse.mode = 'shadow';
    const app = createVerifyApp(genuineInspector(), {}, BODY_LIMIT_BYTES, pulse);
    const exam = await createExam(app);
    mock.timers.tick(10_000);

    const response = await postVerify(app, signedSyntheticVerifyBody(exam, 'robot'));

    assert.equal(response.statusCode, 200);
    assert.deepEqual(response.json(), {
      verdict: 'pass',
      humanPulse: 50,
      attempt: 1,
      attemptsLeft: 2,
      reasons: [],
    });
    await app.close();
  });

  it('reports face-down and generic motion reasons without exposing check facts', async () => {
    const app = createVerifyApp(genuineInspector(), {}, BODY_LIMIT_BYTES, loadPulseConfig({}));
    const exam = await createExam(app);
    mock.timers.tick(10_000);
    const body = signedSyntheticVerifyBody(exam, 'robot', (answer) => {
      const gravity = answer.sensors.gravity;
      if (gravity === undefined) {
        assert.fail('gravity missing');
      }
      gravity.x.fill(0);
      gravity.y.fill(0);
      gravity.z.fill(9.8);
    });

    const response = await postVerify(app, body);

    assert.equal(response.statusCode, 200);
    assert.equal(response.json().verdict, 'fail');
    assert.equal(response.json().humanPulse, 0);
    assert.deepEqual(response.json().reasons, ['not-placed-face-down', 'motion-not-human']);
    await app.close();
  });

  it('reports tilt-not-done when the requested tilt evidence fails', async () => {
    const app = createVerifyApp(genuineInspector(), {}, BODY_LIMIT_BYTES, loadPulseConfig({}));
    const exam = await createExam(app);
    mock.timers.tick(10_000);
    const body = signedSyntheticVerifyBody(exam, 'human', (answer) => {
      const rotationVector = answer.sensors.rotationVector;
      if (rotationVector === undefined) {
        assert.fail('rotation vector missing');
      }
      rotationVector.x.fill(0);
      rotationVector.y.fill(0);
      rotationVector.z.fill(0);
      flattenAccelerometer(answer);
    });

    const response = await postVerify(app, body);

    assert.equal(response.statusCode, 200);
    assert.equal(response.json().verdict, 'fail');
    assert.equal(response.json().humanPulse, 0);
    assert.deepEqual(response.json().reasons, ['tilt-not-done', 'motion-not-human']);
    await app.close();
  });

  it('fails structurally impossible answers with answer-invalid before pulse mode applies', async () => {
    const app = createVerifyApp(genuineInspector(), {}, BODY_LIMIT_BYTES, loadPulseConfig({}));
    const mutations: {
      name: string;
      extraTickMs: number;
      mutate: (answer: SyntheticAnswerObject) => void;
    }[] = [
      {
        name: 'mismatched sensor lengths',
        extraTickMs: 10_000,
        mutate: (answer) => {
          accelerometerOf(answer).x.pop();
        },
      },
      {
        name: 'non-increasing sensor timestamps',
        extraTickMs: 10_000,
        mutate: (answer) => {
          const accelerometer = accelerometerOf(answer);
          const firstTimestampMs = accelerometer.timestampsMs[0];
          if (firstTimestampMs === undefined) {
            assert.fail('timestamp missing');
          }
          accelerometer.timestampsMs[1] = firstTimestampMs;
        },
      },
      {
        name: 'negative sensor timestamps',
        extraTickMs: 10_000,
        mutate: (answer) => {
          accelerometerOf(answer).timestampsMs[0] = -1;
        },
      },
      {
        name: 'negative event timestamps',
        extraTickMs: 10_000,
        mutate: (answer) => {
          const event = answer.events[0];
          if (event === undefined) {
            assert.fail('event missing');
          }
          event.timestampMs = -1;
        },
      },
      {
        name: 'recording longer than maxRunMs',
        extraTickMs: 30_000,
        mutate: (answer) => {
          const accelerometer = accelerometerOf(answer);
          accelerometer.timestampsMs.push(answer.humanTask.maxRunMs + 1);
          accelerometer.x.push(0);
          accelerometer.y.push(0);
          accelerometer.z.push(-9.8);
        },
      },
      {
        name: 'recording longer than server elapsed time',
        extraTickMs: 0,
        mutate: () => {},
      },
    ];

    for (const mutation of mutations) {
      const exam = await createExam(app);
      mock.timers.tick(mutation.extraTickMs);
      const body = signedSyntheticVerifyBody(exam, 'human', mutation.mutate);

      const response = await postVerify(app, body);

      assert.equal(response.statusCode, 200, mutation.name);
      assert.equal(response.json().verdict, 'fail', mutation.name);
      assert.equal(response.json().humanPulse, 0, mutation.name);
      assert.deepEqual(response.json().reasons, ['answer-invalid'], mutation.name);
    }
    await app.close();
  });

  it('passes a correctly signed gzip answer', async () => {
    const app = createVerifyApp(genuineInspector());
    const exam = await createExam(app);
    const answer = answerText(exam);

    const response = await postVerifyGzip(app, verifyBody(exam, answer));

    assert.equal(response.statusCode, 200);
    assert.equal(response.json().verdict, 'pass');
    await app.close();
  });

  it('fails a rejected chip proof without exposing the detailed reason', async () => {
    const app = createVerifyApp(rejectedInspector());
    const exam = await createExam(app);
    const answer = answerText(exam);

    const response = await postVerify(app, verifyBody(exam, answer));

    assert.equal(response.statusCode, 200);
    assert.equal(response.json().verdict, 'fail');
    assert.deepEqual(response.json().reasons, ['chip-proof-rejected']);
    await app.close();
  });

  it('fails a genuine proof signed by another app', async () => {
    const app = createVerifyApp(genuineInspector({ appSigningCertSha256: ['f'.repeat(64)] }));
    const exam = await createExam(app);
    const answer = answerText(exam);

    const response = await postVerify(app, verifyBody(exam, answer));

    assert.equal(response.statusCode, 200);
    assert.deepEqual(response.json().reasons, ['app-not-ours']);
    await app.close();
  });

  it('accepts a colon-separated upper-case app fingerprint from the proof facts', async () => {
    const colonFingerprint = TEST_ANDROID_APP_SIGNING_CERT_SHA256.toUpperCase()
      .replace(/(..)/g, '$1:')
      .slice(0, -1);
    const app = createVerifyApp(genuineInspector({ appSigningCertSha256: [colonFingerprint] }));
    const exam = await createExam(app);

    const response = await postVerify(app, verifyBody(exam, answerText(exam)));

    assert.equal(response.statusCode, 200);
    assert.equal(response.json().verdict, 'pass');
    await app.close();
  });

  it('fails an unlocked device', async () => {
    const app = createVerifyApp(genuineInspector({ deviceLocked: false }));
    const exam = await createExam(app);

    const response = await postVerify(app, verifyBody(exam, answerText(exam)));

    assert.equal(response.statusCode, 200);
    assert.deepEqual(response.json().reasons, ['device-not-trusted']);
    await app.close();
  });

  it('fails a software-backed key', async () => {
    const app = createVerifyApp(genuineInspector({ securityLevel: 'SOFTWARE' }));
    const exam = await createExam(app);

    const response = await postVerify(app, verifyBody(exam, answerText(exam)));

    assert.equal(response.statusCode, 200);
    assert.deepEqual(response.json().reasons, ['device-not-trusted']);
    await app.close();
  });

  it('fails when the answer changes after signing', async () => {
    const app = createVerifyApp(genuineInspector());
    const exam = await createExam(app);
    const answer = answerText(exam);
    const changedAnswer = answer.replace('run-started', 'run-stated');

    const response = await postVerify(app, verifyBody(exam, changedAnswer, signAnswer(answer)));

    assert.equal(response.statusCode, 200);
    assert.deepEqual(response.json().reasons, ['signature-invalid']);
    await app.close();
  });

  it('answers 400 bad-answer when signed JSON is malformed', async () => {
    const app = createVerifyApp(genuineInspector());
    const exam = await createExam(app);
    const malformed = '{"examGUID":';

    const response = await postVerify(app, verifyBody(exam, malformed));

    assert.equal(response.statusCode, 400);
    assert.deepEqual(response.json(), { error: 'bad-answer' });
    await app.close();
  });

  it('fails when the answer exam GUID does not match the exam', async () => {
    const app = createVerifyApp(genuineInspector());
    const exam = await createExam(app);
    const parsed = JSON.parse(answerText(exam));
    parsed.examGUID = OTHER_EXAM_GUID;
    const mismatchedAnswer = JSON.stringify(parsed);

    const response = await postVerify(app, verifyBody(exam, mismatchedAnswer));

    assert.equal(response.statusCode, 200);
    assert.deepEqual(response.json().reasons, ['answer-mismatch']);
    await app.close();
  });

  it('fails when the answer human task does not match the exam', async () => {
    const app = createVerifyApp(genuineInspector());
    const exam = await createExam(app);
    const parsed = JSON.parse(answerText(exam));
    parsed.humanTask.tiltMinDeg++;
    const mismatchedAnswer = JSON.stringify(parsed);

    const response = await postVerify(app, verifyBody(exam, mismatchedAnswer));

    assert.equal(response.statusCode, 200);
    assert.deepEqual(response.json().reasons, ['answer-mismatch']);
    await app.close();
  });

  it('rejects an unknown field in the outer body', async () => {
    const app = createVerifyApp(genuineInspector());
    const exam = await createExam(app);
    const body = { ...verifyBody(exam, answerText(exam)), extra: true };

    const response = await postVerify(app, body);

    assert.equal(response.statusCode, 400);
    assert.deepEqual(response.json(), { error: 'bad-body' });
    await app.close();
  });

  it('rejects an unknown field in the signed answer', async () => {
    const app = createVerifyApp(genuineInspector());
    const exam = await createExam(app);
    const parsed = JSON.parse(answerText(exam));
    parsed.version = 1;
    const answer = JSON.stringify(parsed);

    const response = await postVerify(app, verifyBody(exam, answer));

    assert.equal(response.statusCode, 400);
    assert.deepEqual(response.json(), { error: 'bad-answer' });
    await app.close();
  });

  it('rejects an unknown sensor name in the signed answer', async () => {
    const app = createVerifyApp(genuineInspector());
    const exam = await createExam(app);
    const parsed = JSON.parse(answerText(exam));
    parsed.sensors.proximity = { timestampsMs: [0], x: [0], y: [0], z: [0] };
    const answer = JSON.stringify(parsed);

    const response = await postVerify(app, verifyBody(exam, answer));

    assert.equal(response.statusCode, 400);
    assert.deepEqual(response.json(), { error: 'bad-answer' });
    await app.close();
  });

  it('rejects a sensor list with too many samples', async () => {
    const app = createVerifyApp(genuineInspector());
    const exam = await createExam(app);
    const parsed = JSON.parse(answerText(exam));
    parsed.sensors.accelerometer.x = Array(SENSOR_SAMPLE_LIMIT + 1).fill(0);
    const answer = JSON.stringify(parsed);

    const response = await postVerify(app, verifyBody(exam, answer));

    assert.equal(response.statusCode, 400);
    assert.deepEqual(response.json(), { error: 'bad-answer' });
    await app.close();
  });

  it('counts failed attempts down and refuses a fourth attempt', async () => {
    const app = createVerifyApp(rejectedInspector());
    const exam = await createExam(app);
    const answer = answerText(exam);

    for (const [attempt, attemptsLeft] of [
      [1, 2],
      [2, 1],
      [3, 0],
    ]) {
      const response = await postVerify(app, verifyBody(exam, answer));
      assert.equal(response.statusCode, 200);
      assert.equal(response.json().attempt, attempt);
      assert.equal(response.json().attemptsLeft, attemptsLeft);
    }

    const refused = await postVerify(app, verifyBody(exam, answer));
    assert.equal(refused.statusCode, 409);
    assert.deepEqual(refused.json(), { error: 'no-attempts-left' });
    await app.close();
  });

  it('locks the exam while another attempt is in flight', async () => {
    let inspectionStarted!: () => void;
    let finishInspection!: () => void;
    const started = new Promise<void>((resolve) => {
      inspectionStarted = resolve;
    });
    const finish = new Promise<void>((resolve) => {
      finishInspection = resolve;
    });
    const inspector: DeviceProofInspector = async () => {
      inspectionStarted();
      await finish;
      return { genuine: true, facts: deviceFacts() };
    };
    const app = createVerifyApp(inspector);
    const exam = await createExam(app);
    const answer = answerText(exam);

    const firstResponse = postVerify(app, verifyBody(exam, answer));
    await started;
    const secondResponse = await postVerify(app, verifyBody(exam, answer));

    assert.equal(secondResponse.statusCode, 409);
    assert.deepEqual(secondResponse.json(), { error: 'attempt-in-progress' });

    finishInspection();
    const first = await firstResponse;
    assert.equal(first.statusCode, 200);
    assert.equal(first.json().verdict, 'pass');
    await app.close();
  });

  it('refuses further attempts after a pass', async () => {
    const app = createVerifyApp(genuineInspector());
    const exam = await createExam(app);
    const answer = answerText(exam);

    assert.equal((await postVerify(app, verifyBody(exam, answer))).json().verdict, 'pass');
    const response = await postVerify(app, verifyBody(exam, answer));

    assert.equal(response.statusCode, 409);
    assert.deepEqual(response.json(), { error: 'exam-passed' });
    await app.close();
  });

  it('answers 404 for an unknown exam', async () => {
    const app = createVerifyApp(genuineInspector());
    const exam = { examGUID: OTHER_EXAM_GUID, humanTask: {} };
    const answer = answerText(exam);

    const response = await postVerify(app, verifyBody(exam, answer));

    assert.equal(response.statusCode, 404);
    assert.deepEqual(response.json(), { error: 'exam-not-found' });
    await app.close();
  });

  it('answers 404 for an expired exam', async () => {
    const app = createVerifyApp(genuineInspector());
    const exam = await createExam(app);
    const answer = answerText(exam);
    mock.timers.tick(180_000);

    const response = await postVerify(app, verifyBody(exam, answer));

    assert.equal(response.statusCode, 404);
    assert.deepEqual(response.json(), { error: 'exam-not-found' });
    await app.close();
  });

  it('answers 503 when device proof is unavailable and still counts the attempt', async () => {
    let unavailable = true;
    const inspector: DeviceProofInspector = async () => {
      if (unavailable) {
        return { genuine: false, reason: 'device-proof-unavailable', detail: 'synthetic outage' };
      }

      return { genuine: false, reason: 'chain-rejected', detail: 'synthetic rejection' };
    };
    const app = createVerifyApp(inspector);
    const exam = await createExam(app);
    const answer = answerText(exam);

    const unavailableResponse = await postVerify(app, verifyBody(exam, answer));
    assert.equal(unavailableResponse.statusCode, 503);
    assert.deepEqual(unavailableResponse.json(), { error: 'device-proof-unavailable' });

    unavailable = false;
    const secondResponse = await postVerify(app, verifyBody(exam, answer));
    assert.equal(secondResponse.statusCode, 200);
    assert.equal(secondResponse.json().attempt, 2);
    assert.equal(secondResponse.json().attemptsLeft, 1);
    await app.close();
  });

  it('answers 400 platform-not-supported for an ios exam', async () => {
    const app = createVerifyApp(genuineInspector());
    const exam = await createExam(app, 'ios');

    const response = await postVerify(app, verifyBody(exam, answerText(exam)));

    assert.equal(response.statusCode, 400);
    assert.deepEqual(response.json(), { error: 'platform-not-supported' });
    await app.close();
  });

  it('answers 413 for a gzip bomb', async () => {
    const app = createVerifyApp(genuineInspector(), { answerMaxBytes: 1024 });
    const compressedBomb = gzipSync(Buffer.alloc(100_000, 97));

    const response = await app.inject({
      method: 'POST',
      url: '/v1/verify-exam',
      payload: compressedBomb,
      remoteAddress: '203.0.113.1',
      headers: { 'content-type': 'application/json', 'content-encoding': 'gzip' },
    });

    assert.equal(response.statusCode, 413);
    assert.deepEqual(response.json(), { error: 'answer-too-large' });
    await app.close();
  });

  it('answers 400 for broken gzip', async () => {
    const app = createVerifyApp(genuineInspector());

    const response = await app.inject({
      method: 'POST',
      url: '/v1/verify-exam',
      payload: Buffer.from('this is not gzip'),
      remoteAddress: '203.0.113.1',
      headers: { 'content-type': 'application/json', 'content-encoding': 'gzip' },
    });

    assert.equal(response.statusCode, 400);
    assert.deepEqual(response.json(), { error: 'bad-body' });
    await app.close();
  });

  it('refuses with 429 after the per-IP verify limit until the minute is over', async () => {
    const app = createVerifyApp(genuineInspector(), { rateLimitPerMinute: 2 });
    assert.equal((await postVerify(app, { nonsense: true })).statusCode, 400);
    assert.equal((await postVerify(app, { nonsense: true })).statusCode, 400);

    mock.timers.tick(20_000);
    const limited = await postVerify(app, { nonsense: true });
    assert.equal(limited.statusCode, 429);
    assert.equal(limited.headers['retry-after'], '40');
    assert.deepEqual(limited.json(), { error: 'too-many-requests' });
    assert.equal((await postVerify(app, { nonsense: true }, '203.0.113.2')).statusCode, 400);

    mock.timers.tick(40_000);
    assert.equal((await postVerify(app, { nonsense: true })).statusCode, 400);
    await app.close();
  });
});
