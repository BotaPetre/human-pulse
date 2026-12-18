import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it, mock } from 'node:test';
import { ExamRepository, type IExam } from '../src/repositories/exam.repository.ts';
import { createTestApp, postExam, VALID_CUSTOMER_REQUEST_GUID } from './helpers.ts';

const START_MS = 1_800_000_000_000;
const validBody = {
  customerRequestGUID: VALID_CUSTOMER_REQUEST_GUID,
  platform: 'android',
  lib: 'android/1.0.0',
};

beforeEach(() => {
  mock.timers.enable({ apis: ['Date'], now: START_MS });
});

afterEach(() => {
  mock.timers.reset();
});

describe('POST /v1/start-exam', () => {
  it('returns a device task, expiry, attempts and a human task', async () => {
    const app = createTestApp();
    const response = await postExam(app, validBody);

    assert.equal(response.statusCode, 200);
    const exam = response.json();
    assert.match(
      exam.examGUID,
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    );
    assert.equal(Buffer.from(exam.deviceTask, 'base64url').length, 32);
    assert.equal(exam.expiresAt, START_MS + 180_000);
    assert.equal(exam.maxAttempts, 3);
    assert.equal('version' in exam.humanTask, false);
    assert.equal(exam.humanTask.placementOrientation, 'faceDown');
    assert.equal(exam.humanTask.maxRunMs, 30_000);
    await app.close();
  });

  it('gives each exam its own GUID and device task', async () => {
    const app = createTestApp();
    const first = (await postExam(app, validBody)).json();
    const second = (await postExam(app, validBody)).json();

    assert.notEqual(first.examGUID, second.examGUID);
    assert.notEqual(first.deviceTask, second.deviceTask);
    await app.close();
  });

  it('keeps every task value within its range', async () => {
    const app = createTestApp();
    for (let run = 0; run < 200; run++) {
      const { humanTask: task } = (await postExam(app, validBody)).json();

      assert.ok(['left', 'right', 'forward', 'back'].includes(task.tiltDirection));
      assert.ok(task.tiltMinDeg >= 22 && task.tiltMinDeg <= 30);
      assert.ok(task.tiltHoldMs >= 220 && task.tiltHoldMs <= 350);
      assert.ok([7, 9].includes(task.buzzPatternMs.length));
      task.buzzPatternMs.forEach((ms: number, index: number) => {
        const isPulse = index % 2 === 0;
        if (isPulse) {
          assert.ok(ms >= 70 && ms <= 170);
        } else {
          assert.ok(ms >= 180 && ms <= 320);
        }
      });
    }
    await app.close();
  });

  it('accepts an upper-case customer request GUID', async () => {
    const app = createTestApp();
    const customerRequestGUID = VALID_CUSTOMER_REQUEST_GUID.toUpperCase();
    const response = await postExam(app, { ...validBody, customerRequestGUID, platform: 'ios' });

    assert.equal(response.statusCode, 200);
    await app.close();
  });

  const badBodies: [string, unknown][] = [
    [
      'a customer request GUID without dashes',
      { ...validBody, customerRequestGUID: 'a'.repeat(32) },
    ],
    [
      'a customer request GUID with a urn prefix',
      { ...validBody, customerRequestGUID: `urn:uuid:${VALID_CUSTOMER_REQUEST_GUID}` },
    ],
    [
      'a customer request GUID with braces',
      { ...validBody, customerRequestGUID: `{${VALID_CUSTOMER_REQUEST_GUID}}` },
    ],
    [
      'a customer request GUID with a non-hex digit',
      { ...validBody, customerRequestGUID: `${VALID_CUSTOMER_REQUEST_GUID.slice(0, 35)}g` },
    ],
    [
      'a customer request GUID that is a number',
      { ...validBody, customerRequestGUID: 1234567890123456 },
    ],
    ['a missing customer request GUID', { platform: 'android', lib: 'android/1.0.0' }],
    ['a missing lib', { customerRequestGUID: VALID_CUSTOMER_REQUEST_GUID, platform: 'android' }],
    ['an unknown platform', { ...validBody, platform: 'windows' }],
    ['an empty lib', { ...validBody, lib: '' }],
    ['a lib that is too long', { ...validBody, lib: 'x'.repeat(65) }],
    ['an unknown field', { ...validBody, extra: true }],
  ];
  for (const [name, body] of badBodies) {
    it(`refuses ${name} with 400`, async () => {
      const app = createTestApp();
      const response = await postExam(app, body);

      assert.equal(response.statusCode, 400);
      await app.close();
    });
  }

  it('refuses with 503 when too many exams are open, until they expire', async () => {
    const app = createTestApp({ maxOpenExams: 2 });
    assert.equal((await postExam(app, validBody)).statusCode, 200);
    assert.equal((await postExam(app, validBody)).statusCode, 200);

    const full = await postExam(app, validBody);
    assert.equal(full.statusCode, 503);
    assert.deepEqual(full.json(), { error: 'too-many-open-exams' });

    mock.timers.tick(180_000);
    assert.equal((await postExam(app, validBody)).statusCode, 200);
    await app.close();
  });

  it('refuses with 429 after the per-IP limit, for that IP only, until the minute is over', async () => {
    const app = createTestApp({ rateLimitPerMinute: 30 });
    for (let request = 0; request < 30; request++) {
      assert.equal((await postExam(app, validBody)).statusCode, 200);
    }

    mock.timers.tick(20_000);
    const limited = await postExam(app, validBody);
    assert.equal(limited.statusCode, 429);
    assert.equal(limited.headers['retry-after'], '40');
    assert.equal((await postExam(app, validBody, '203.0.113.2')).statusCode, 200);

    mock.timers.tick(40_000);
    assert.equal((await postExam(app, validBody)).statusCode, 200);
    await app.close();
  });

  it('counts a bad body against the per-IP limit too', async () => {
    const app = createTestApp({ rateLimitPerMinute: 1 });
    assert.equal((await postExam(app, { nonsense: true })).statusCode, 400);
    assert.equal((await postExam(app, validBody)).statusCode, 429);
    await app.close();
  });

  it('ignores X-Forwarded-For unless a proxy is trusted', async () => {
    const direct = createTestApp({ rateLimitPerMinute: 1 });
    await postExam(direct, validBody, '10.0.0.1', { 'x-forwarded-for': '198.51.100.1' });
    const sameSender = await postExam(direct, validBody, '10.0.0.1', {
      'x-forwarded-for': '198.51.100.2',
    });
    assert.equal(sameSender.statusCode, 429);
    await direct.close();

    const behindCaddy = createTestApp({ rateLimitPerMinute: 1 }, 1);
    await postExam(behindCaddy, validBody, '10.0.0.1', { 'x-forwarded-for': '198.51.100.1' });
    const otherPhone = await postExam(behindCaddy, validBody, '10.0.0.1', {
      'x-forwarded-for': '198.51.100.2',
    });
    assert.equal(otherPhone.statusCode, 200);
    await behindCaddy.close();
  });
});

describe('ExamRepository', () => {
  /** Only the fields expiry depends on matter here. */
  function examExpiringAt(examGUID: string, expiresAt: number): IExam {
    return {
      examGUID,
      customerRequestGUID: VALID_CUSTOMER_REQUEST_GUID,
      platform: 'android',
      lib: 'android/1.0.0',
      deviceTask: Buffer.alloc(32),
      humanTask: {
        tiltDirection: 'left',
        tiltMinDeg: 22,
        tiltHoldMs: 220,
        placementOrientation: 'faceDown',
        buzzPatternMs: [100],
        maxRunMs: 30_000,
      },
      createdAt: START_MS,
      expiresAt,
      attemptsUsed: 0,
      attemptInProgress: false,
      passed: false,
    };
  }

  it('finds an exam only until it expires', () => {
    const repository = new ExamRepository();
    repository.save(examExpiringAt('a', START_MS + 180_000));

    mock.timers.tick(179_999);
    assert.ok(repository.find('a'));

    mock.timers.tick(1);
    assert.equal(repository.find('a'), undefined);
    assert.equal(repository.count(), 0);
  });

  it('deletes only expired exams', () => {
    const repository = new ExamRepository();
    repository.save(examExpiringAt('old', START_MS + 1_000));
    repository.save(examExpiringAt('new', START_MS + 180_000));

    mock.timers.tick(1_000);
    repository.deleteExpired();

    assert.equal(repository.count(), 1);
    assert.ok(repository.find('new'));
  });
});
