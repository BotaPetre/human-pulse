import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { loadVerifyConfig } from '../src/config.ts';
import { TEST_ANDROID_APP_SIGNING_CERT_SHA256 } from './helpers.ts';

describe('loadVerifyConfig', () => {
  it('requires the Android app signing certificate fingerprint', () => {
    assert.throws(() => loadVerifyConfig({}), /HP_ANDROID_APP_SIGNING_CERT_SHA256 is required/);
  });

  it('normalizes uppercase colon-separated hexadecimal', () => {
    const withColons = TEST_ANDROID_APP_SIGNING_CERT_SHA256.toUpperCase()
      .replace(/(..)/g, '$1:')
      .slice(0, -1);
    const config = loadVerifyConfig({ HP_ANDROID_APP_SIGNING_CERT_SHA256: withColons });

    assert.equal(config.androidAppSigningCertSha256, TEST_ANDROID_APP_SIGNING_CERT_SHA256);
    assert.equal(config.rateLimitPerMinute, 30);
    assert.equal(config.answerMaxBytes, 2 * 1024 * 1024);
  });

  it('reads verify limits and rejects a malformed fingerprint', () => {
    const config = loadVerifyConfig({
      HP_ANDROID_APP_SIGNING_CERT_SHA256: TEST_ANDROID_APP_SIGNING_CERT_SHA256,
      HP_VERIFY_RATE_LIMIT_PER_MINUTE: '12',
      HP_ANSWER_MAX_BYTES: '1024',
    });

    assert.equal(config.rateLimitPerMinute, 12);
    assert.equal(config.answerMaxBytes, 1024);
    assert.throws(
      () => loadVerifyConfig({ HP_ANDROID_APP_SIGNING_CERT_SHA256: 'not hexadecimal' }),
      /64 hex characters/,
    );
  });
});
