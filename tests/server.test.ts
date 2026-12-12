import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { env } from '../src/config/env';
import { buildServer } from '../src/api/app';
import { fakeDeps } from './helpers/fakes';

async function setup(opts: Parameters<typeof fakeDeps>[0] = {}) {
  const deps = fakeDeps(opts);
  const app = await buildServer(deps as any);
  return { app, deps };
}

describe('Server', () => {
  beforeEach(() => env.apiKeys.clear());

  describe('Swagger', () => {
    it('serves the Swagger UI at /docs', async () => {
      const { app } = await setup();
      const res = await app.inject('/docs/');
      assert.equal(res.statusCode, 200);
      assert.match(String(res.headers['content-type']), /text\/html/);
    });

    it('documents every route in the OpenAPI spec', async () => {
      const { app } = await setup();
      const spec = (await app.inject('/docs/json')).json();
      const expected = [
        '/api/v1/health',
        '/metrics',
        '/api/v1/jobs',
        '/api/v1/jobs/{id}',
        '/api/v1/jobs/{id}/cancel',
        '/api/v1/jobs/{id}/retry',
        '/api/v1/workers',
      ];
      for (const path of expected) assert.ok(spec.paths[path], `missing ${path}`);
      assert.ok(spec.paths['/api/v1/jobs'].post.requestBody);
      assert.ok(spec.components.securitySchemes.apiKey);
      assert.deepEqual(spec.paths['/api/v1/health'].get.security, []);
    });

    it('keeps /docs open and free of rate limiting when API keys are set', async () => {
      env.apiKeys.add('k1');
      const { app, deps } = await setup();
      assert.equal((await app.inject('/docs/')).statusCode, 200);
      assert.equal((await app.inject('/docs/json')).statusCode, 200);
      assert.equal(deps.redis.evalCalls, 0);
    });
  });

  describe('Health', () => {
    it('returns ok and skips rate limiting', async () => {
      const { app, deps } = await setup();
      const res = await app.inject('/api/v1/health');
      assert.equal(res.statusCode, 200);
      assert.deepEqual(res.json(), { status: 'ok', postgres: 'connected', redis: 'connected' });
      assert.equal(deps.redis.evalCalls, 0);
    });

    it('returns 503 and names the failing dependency without leaking the error', async () => {
      const { app, deps } = await setup();
      deps.redis.pingError = new Error('NOAUTH secret-redis-host:6379');
      const res = await app.inject('/api/v1/health');
      assert.equal(res.statusCode, 503);
      assert.deepEqual(res.json(), { status: 'degraded', postgres: 'connected', redis: 'down' });
      assert.ok(!res.body.includes('secret-redis-host'));
    });
  });

  describe('Metrics', () => {
    it('returns Prometheus text with job and worker counts', async () => {
      const { app } = await setup({
        responses: [
          {
            rows: [
              { status: 'queued', count: 3 },
              { status: 'failed', count: 1 },
            ],
          },
          { rows: [{ count: 2 }] },
        ],
      });
      const res = await app.inject('/metrics');
      assert.equal(res.statusCode, 200);
      assert.match(String(res.headers['content-type']), /text\/plain; version=0.0.4/);
      assert.match(res.body, /jobs_total\{status="queued"\} 3/);
      assert.match(res.body, /jobs_total\{status="failed"\} 1/);
      assert.match(res.body, /workers_online 2/);
    });

    it('accepts a Prometheus bearer token instead of an API key, without rate limiting', async () => {
      env.apiKeys.add('k1');
      env.metricsToken = 'metrics-token-1234567890abcd';
      try {
        const { app, deps } = await setup();
        const ok = await app.inject({
          url: '/metrics',
          headers: { authorization: 'Bearer metrics-token-1234567890abcd' },
        });
        const wrong = await app.inject({
          url: '/metrics',
          headers: { authorization: 'Bearer nope' },
        });
        const none = await app.inject('/metrics');

        assert.equal(ok.statusCode, 200);
        assert.equal(wrong.statusCode, 401);
        assert.equal(none.statusCode, 401);
        assert.equal(deps.redis.evalCalls, 2);
      } finally {
        env.metricsToken = '';
      }
    });

    it('does not let the metrics token open any other endpoint', async () => {
      env.apiKeys.add('k1');
      env.metricsToken = 'metrics-token-1234567890abcd';
      try {
        const { app } = await setup();
        const res = await app.inject({
          url: '/api/v1/workers',
          headers: { authorization: 'Bearer metrics-token-1234567890abcd' },
        });
        assert.equal(res.statusCode, 401);
      } finally {
        env.metricsToken = '';
      }
    });

    it('counts only workers with a fresh heartbeat as online', async () => {
      const { app, deps } = await setup();
      await app.inject('/metrics');
      const workerQuery = deps.pool.calls[1];
      assert.match(workerQuery.sql, /last_heartbeat >= NOW\(\) - make_interval\(secs => \$1\)/);
      assert.deepEqual(workerQuery.params, [env.workerStaleSeconds]);
    });
  });

  describe('Hooks', () => {
    it('adds security headers', async () => {
      const { app } = await setup();
      const res = await app.inject('/api/v1/health');
      assert.equal(res.headers['x-content-type-options'], 'nosniff');
      assert.equal(res.headers['x-frame-options'], 'DENY');
    });

    it('returns 429 when the rate limit bucket is empty', async () => {
      const { app } = await setup({ evalResult: [0, 0, 2500] });
      const res = await app.inject('/api/v1/workers');
      assert.equal(res.statusCode, 429);
      assert.equal(res.headers['retry-after'], '3');
    });

    it('returns 401 without a valid API key when keys are configured', async () => {
      env.apiKeys.add('k1');
      const { app } = await setup();
      assert.equal((await app.inject('/api/v1/workers')).statusCode, 401);
      assert.equal(
        (await app.inject({ url: '/api/v1/workers', headers: { 'x-api-key': 'k1' } })).statusCode,
        200
      );
    });

    it('hides internal error messages behind a generic 500', async () => {
      const { app, deps } = await setup();
      deps.pool.query = async () => {
        throw new Error('password authentication failed for user postgres');
      };
      const res = await app.inject('/api/v1/workers');
      assert.equal(res.statusCode, 500);
      assert.deepEqual(res.json(), { error: 'Internal Server Error' });
    });

    it('accepts an empty body sent with Content-Type: application/json', async () => {
      const { app } = await setup({ responses: [{ rows: [] }] });
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/jobs/11111111-1111-4111-8111-111111111111/cancel',
        headers: { 'content-type': 'application/json' },
      });
      assert.equal(res.statusCode, 404);
    });

    it('still rejects malformed JSON and prototype poisoning', async () => {
      const { app } = await setup();
      const bad = await app.inject({
        method: 'POST',
        url: '/api/v1/jobs',
        headers: { 'content-type': 'application/json' },
        payload: '{"type":',
      });
      const poisoned = await app.inject({
        method: 'POST',
        url: '/api/v1/jobs',
        headers: { 'content-type': 'application/json' },
        payload: '{"type":"demo.echo","__proto__":{"admin":true}}',
      });
      assert.equal(bad.statusCode, 400);
      assert.equal(poisoned.statusCode, 400);
    });

    it('returns 400, not a crash, when POST /jobs has an empty JSON body', async () => {
      const { app } = await setup();
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/jobs',
        headers: { 'content-type': 'application/json' },
      });
      assert.equal(res.statusCode, 400);
    });

    it('returns validation messages for 400 errors', async () => {
      const { app } = await setup();
      const res = await app.inject('/api/v1/jobs/not-a-uuid');
      assert.equal(res.statusCode, 400);
      assert.match(res.json().error, /uuid/);
    });
  });
});
