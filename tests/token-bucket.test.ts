import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createTokenBucketHook } from '../src/rate-limit/token-bucket';

function createMockReply() {
  const headers: Record<string, unknown> = {};
  let statusCode = 200;
  let body: unknown = null;

  return {
    headers,
    get statusCode() {
      return statusCode;
    },
    get body() {
      return body;
    },
    header(name: string, value: unknown) {
      headers[name] = value;
      return this;
    },
    code(code: number) {
      statusCode = code;
      return this;
    },
    send(payload: unknown) {
      body = payload;
      return this;
    },
  };
}

describe('Token Bucket Rate Limiter', () => {
  it('skips rate limiting for /api/v1/health', async () => {
    let evalCalled = false;
    const mockRedis = {
      eval: async () => {
        evalCalled = true;
        return [1, 59, 0];
      },
    } as any;

    const hook = createTokenBucketHook(mockRedis);
    const reply = createMockReply();

    await hook(
      {
        url: '/api/v1/health',
        routeOptions: { url: '/api/v1/health' },
        headers: {},
        ip: '127.0.0.1',
      } as any,
      reply as any
    );

    assert.equal(evalCalled, false);
    assert.equal(reply.statusCode, 200);
  });

  it('allows request and sets X-RateLimit headers when tokens are available', async () => {
    const mockRedis = {
      eval: async () => [1, 59, 0],
    } as any;

    const hook = createTokenBucketHook(mockRedis);
    const reply = createMockReply();

    await hook(
      {
        url: '/api/v1/jobs',
        routeOptions: { url: '/api/v1/jobs' },
        headers: { 'x-api-key': 'tenant-1' },
        ip: '127.0.0.1',
      } as any,
      reply as any
    );

    assert.equal(reply.statusCode, 200);
    assert.equal(reply.headers['X-RateLimit-Remaining'], 59);
    assert.ok(reply.headers['X-RateLimit-Limit']);
    assert.ok(reply.headers['X-RateLimit-Reset']);
  });

  it('returns 429 and Retry-After when bucket is empty', async () => {
    const mockRedis = {
      eval: async () => [0, 0, 2500],
    } as any;

    const hook = createTokenBucketHook(mockRedis);
    const reply = createMockReply();

    await hook(
      {
        url: '/api/v1/jobs',
        routeOptions: { url: '/api/v1/jobs' },
        headers: {},
        ip: '127.0.0.1',
      } as any,
      reply as any
    );

    assert.equal(reply.statusCode, 429);
    assert.equal(reply.headers['Retry-After'], 3);
    assert.deepEqual(reply.body, {
      error: 'Too Many Requests',
      message: 'Rate limit exceeded. Please retry after the indicated period.',
      retryAfterSeconds: 3,
    });
  });
});
