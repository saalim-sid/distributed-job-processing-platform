import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'fs';
import os from 'os';
import path from 'path';
import { assertProductionConfig, env, readSecret } from '../src/config/env';

describe('assertProductionConfig', () => {
  const saved = { ...env, apiKeys: new Set(env.apiKeys) };

  beforeEach(() => {
    env.nodeEnv = 'production';
    env.apiKeys = new Set(['a'.repeat(32)]);
    env.webhookSecret = 's'.repeat(32);
    env.webhookAllowPrivate = false;
    env.databaseUrl = 'postgresql://app:pw@db.internal:5432/jobs';
    env.redisUrl = 'rediss://cache.internal:6380';
  });

  afterEach(() => Object.assign(env, saved));

  it('passes with safe settings', () => {
    assertProductionConfig();
  });

  it('does nothing outside production', () => {
    env.nodeEnv = 'development';
    env.apiKeys = new Set();
    assertProductionConfig();
  });

  it('fails when the database or Redis URL is left on the local default', () => {
    env.databaseUrl = 'postgresql://postgres:postgres@localhost:5432/job_platform';
    env.redisUrl = 'redis://localhost:6379';
    assert.throws(assertProductionConfig, /DATABASE_URL must be set; REDIS_URL must be set/);
  });

  it('fails without API keys', () => {
    env.apiKeys = new Set();
    assert.throws(assertProductionConfig, /API_KEYS must be set/);
  });

  it('fails with a short API key', () => {
    env.apiKeys = new Set(['short']);
    assert.throws(assertProductionConfig, /24\+ chars/);
  });

  it('fails with the default or a short webhook secret', () => {
    env.webhookSecret = 'dev-webhook-secret-change-me';
    assert.throws(assertProductionConfig, /WEBHOOK_SECRET/);
  });

  it('fails with a short metrics token', () => {
    env.metricsToken = 'short';
    assert.throws(assertProductionConfig, /METRICS_TOKEN/);
  });

  it('fails when private webhooks are allowed', () => {
    env.webhookAllowPrivate = true;
    assert.throws(assertProductionConfig, /WEBHOOK_ALLOW_PRIVATE/);
  });
});

describe('readSecret', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'secret-'));
  const file = path.join(dir, 'webhook_secret');
  writeFileSync(file, 'from-file-secret\n');

  it('reads the plain variable', () => {
    assert.equal(readSecret('X', { X: 'plain' }), 'plain');
  });

  it('reads and trims the value from a *_FILE path', () => {
    assert.equal(readSecret('X', { X_FILE: file }), 'from-file-secret');
  });

  it('returns undefined when neither is set', () => {
    assert.equal(readSecret('X', {}), undefined);
  });

  it('refuses both at once, so there is no doubt which one wins', () => {
    assert.throws(() => readSecret('X', { X: 'a', X_FILE: file }), /not both/);
  });

  it('fails loudly when the file is missing', () => {
    assert.throws(() => readSecret('X', { X_FILE: '/no/such/file' }), /Cannot read X_FILE/);
  });
});
