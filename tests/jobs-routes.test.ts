import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import Fastify from 'fastify';
import { env } from '../src/config/env';
import { jobRoutes } from '../src/api/routes/jobs';
import { fakePool, fakeQueue, fakeRedis } from './helpers/fakes';

const JOB_ID = '11111111-1111-4111-8111-111111111111';
const CREATED = { id: JOB_ID, status: 'queued', created_at: '2026-12-12T00:00:00.000Z' };

async function setup(
  responses: { rows: any[]; rowCount?: number }[] = [],
  existingJob: { remove: () => Promise<void> } | null = null
) {
  const pool = fakePool(responses);
  const queue = fakeQueue(existingJob);
  const redis = fakeRedis();
  const app = Fastify();
  await app.register(jobRoutes, { pool, queue, redis } as any);
  return { app, pool, queue, redis };
}

describe('POST /api/v1/jobs', () => {
  it('returns 400 when type is missing', async () => {
    const { app, pool } = await setup();
    const res = await app.inject({ method: 'POST', url: '/api/v1/jobs', payload: { payload: {} } });
    assert.equal(res.statusCode, 400);
    assert.equal(pool.calls.length, 0);
  });

  it('returns 400 for an unknown job type', async () => {
    const { app, pool } = await setup();
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/jobs',
      payload: { type: 'no.such.type' },
    });
    assert.equal(res.statusCode, 400);
    assert.equal(pool.calls.length, 0);
  });

  it('returns 400 for an out-of-range priority', async () => {
    const { app } = await setup();
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/jobs',
      payload: { type: 'demo.echo', priority: -1 },
    });
    assert.equal(res.statusCode, 400);
  });

  it('returns 400 for a private webhook URL', async () => {
    const { app, pool } = await setup();
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/jobs',
      payload: { type: 'demo.echo', webhookUrl: 'http://169.254.169.254/latest' },
    });
    assert.equal(res.statusCode, 400);
    assert.equal(pool.calls.length, 0);
  });

  it('creates the job and enqueues it with the right options', async () => {
    const { app, queue } = await setup([{ rows: [CREATED] }]);
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/jobs',
      payload: {
        type: 'demo.echo',
        payload: { to: 'a@b.com' },
        priority: 5,
        maxAttempts: 4,
        delayMs: 1000,
      },
    });

    assert.equal(res.statusCode, 201);
    assert.deepEqual(res.json(), {
      jobId: JOB_ID,
      status: 'queued',
      createdAt: CREATED.created_at,
    });
    assert.equal(queue.added.length, 1);
    assert.equal(queue.added[0].name, 'demo.echo');
    assert.deepEqual(queue.added[0].opts, { jobId: JOB_ID, priority: 5, attempts: 4, delay: 1000 });
  });

  it('marks the job failed when enqueue fails', async () => {
    const { app, pool, queue } = await setup([{ rows: [CREATED] }]);
    queue.failAdd = new Error('redis down');

    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/jobs',
      payload: { type: 'demo.echo' },
    });

    assert.equal(res.statusCode, 500);
    assert.match(pool.calls[1].sql, /status = 'failed'/);
    assert.deepEqual(pool.calls[1].params, [JOB_ID, 'Enqueue failed: redis down']);
  });
});

describe('POST /api/v1/jobs idempotency', () => {
  const IDEM_KEY = 'idempotency:ip:127.0.0.1:abc';
  const post = (app: Awaited<ReturnType<typeof setup>>['app'], headers: Record<string, string>) =>
    app.inject({
      method: 'POST',
      url: '/api/v1/jobs',
      headers: { 'idempotency-key': 'abc', ...headers },
      payload: { type: 'demo.echo' },
    });

  beforeEach(() => env.apiKeys.clear());
  afterEach(() => env.apiKeys.clear());

  it('reserves the key, then stores the response scoped to the caller', async () => {
    const { app, redis } = await setup([{ rows: [CREATED] }]);
    const res = await post(app, {});

    assert.equal(res.statusCode, 201);
    assert.deepEqual(redis.setArgs[0], [IDEM_KEY, '__pending__', 'EX', 86400, 'NX']);
    assert.equal(redis.store.get(IDEM_KEY), JSON.stringify(res.json()));
  });

  it('returns the cached response for a repeated key without creating a job', async () => {
    const { app, pool, queue, redis } = await setup();
    const cached = { jobId: JOB_ID, status: 'queued', createdAt: CREATED.created_at };
    redis.store.set(IDEM_KEY, JSON.stringify(cached));

    const res = await post(app, {});

    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.json(), cached);
    assert.equal(pool.calls.length, 0);
    assert.equal(queue.added.length, 0);
  });

  it('returns 409 while the same key is still in progress', async () => {
    const { app, pool, redis } = await setup();
    redis.store.set(IDEM_KEY, '__pending__');

    const res = await post(app, {});

    assert.equal(res.statusCode, 409);
    assert.equal(pool.calls.length, 0);
  });

  it('keeps keys separate per API key, so tenants never see each other', async () => {
    env.apiKeys.add('tenant-a-key');
    env.apiKeys.add('tenant-b-key');
    const other = { ...CREATED, id: '22222222-2222-4222-8222-222222222222' };
    const { app, queue } = await setup([{ rows: [CREATED] }, { rows: [other] }]);

    const a = await post(app, { 'x-api-key': 'tenant-a-key' });
    const b = await post(app, { 'x-api-key': 'tenant-b-key' });

    assert.equal(a.statusCode, 201);
    assert.equal(b.statusCode, 201);
    assert.notEqual(a.json().jobId, b.json().jobId);
    assert.equal(queue.added.length, 2);
  });

  it('never stores the raw API key in Redis', async () => {
    env.apiKeys.add('tenant-a-key');
    const { app, redis } = await setup([{ rows: [CREATED] }]);
    await post(app, { 'x-api-key': 'tenant-a-key' });
    for (const key of redis.store.keys()) assert.ok(!key.includes('tenant-a-key'));
  });

  it('releases the key when creating the job fails, so the client can retry', async () => {
    const { app, queue, redis } = await setup([{ rows: [CREATED] }]);
    queue.failAdd = new Error('redis down');

    const res = await post(app, {});

    assert.equal(res.statusCode, 500);
    assert.equal(redis.store.has(IDEM_KEY), false);
  });

  it('rejects an Idempotency-Key longer than 255 chars', async () => {
    const { app } = await setup();
    const res = await post(app, { 'idempotency-key': 'x'.repeat(256) });
    assert.equal(res.statusCode, 400);
  });
});

describe('GET /api/v1/jobs/:id', () => {
  it('returns 400 for a non-UUID id', async () => {
    const { app } = await setup();
    const res = await app.inject(`/api/v1/jobs/missing-id`);
    assert.equal(res.statusCode, 400);
  });

  it('returns 404 when the job does not exist', async () => {
    const { app } = await setup([{ rows: [] }]);
    const res = await app.inject(`/api/v1/jobs/${JOB_ID}`);
    assert.equal(res.statusCode, 404);
    assert.deepEqual(res.json(), { error: 'Job not found' });
  });

  it('returns the job with its attempts', async () => {
    const attempts = [{ attempt_number: 1, status: 'failed' }];
    const { app } = await setup([{ rows: [{ id: JOB_ID }] }, { rows: attempts }]);
    const res = await app.inject(`/api/v1/jobs/${JOB_ID}`);
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.json(), { job: { id: JOB_ID }, attempts });
  });
});

describe('GET /api/v1/jobs', () => {
  it('uses default paging and no status filter', async () => {
    const { app, pool } = await setup([{ rows: [] }]);
    const res = await app.inject('/api/v1/jobs');
    assert.equal(res.statusCode, 200);
    assert.deepEqual(pool.calls[0].params, [null, 50, 0]);
  });

  it('passes status, limit and offset through', async () => {
    const { app, pool } = await setup([{ rows: [] }]);
    await app.inject('/api/v1/jobs?status=failed&limit=10&offset=20');
    assert.deepEqual(pool.calls[0].params, ['failed', 10, 20]);
  });

  it('rejects an unknown status and a limit above 100', async () => {
    const { app } = await setup();
    assert.equal((await app.inject('/api/v1/jobs?status=bogus')).statusCode, 400);
    assert.equal((await app.inject('/api/v1/jobs?limit=500')).statusCode, 400);
  });
});

describe('POST /api/v1/jobs/:id/cancel', () => {
  it('returns 404 and leaves the queue alone when the job is not cancellable', async () => {
    const { app, queue } = await setup([{ rows: [] }]);
    const res = await app.inject({ method: 'POST', url: `/api/v1/jobs/${JOB_ID}/cancel` });
    assert.equal(res.statusCode, 404);
    assert.equal(queue.getJobCalls, 0);
  });

  it('cancels in the database first, then removes from the queue', async () => {
    let removed = false;
    const { app } = await setup([{ rows: [{ id: JOB_ID, status: 'cancelled' }] }], {
      remove: async () => {
        removed = true;
      },
    });
    const res = await app.inject({ method: 'POST', url: `/api/v1/jobs/${JOB_ID}/cancel` });
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.json(), { id: JOB_ID, status: 'cancelled' });
    assert.ok(removed);
  });

  it('still returns 200 when the queue job is locked by a worker', async () => {
    const { app } = await setup([{ rows: [{ id: JOB_ID, status: 'cancelled' }] }], {
      remove: async () => {
        throw new Error('locked');
      },
    });
    const res = await app.inject({ method: 'POST', url: `/api/v1/jobs/${JOB_ID}/cancel` });
    assert.equal(res.statusCode, 200);
  });
});

describe('POST /api/v1/jobs/:id/retry', () => {
  it('returns 404 when the job is not failed', async () => {
    const { app } = await setup([{ rows: [] }]);
    const res = await app.inject({ method: 'POST', url: `/api/v1/jobs/${JOB_ID}/retry` });
    assert.equal(res.statusCode, 404);
  });

  it('removes the old queue entry before re-adding the job', async () => {
    const order: string[] = [];
    const failedJob = {
      id: JOB_ID,
      type: 'video.transcode',
      payload: {},
      priority: 10,
      max_attempts: 3,
      webhook_url: null,
    };
    const { app, queue } = await setup([{ rows: [failedJob] }], {
      remove: async () => {
        order.push('remove');
      },
    });
    const add = queue.add.bind(queue);
    queue.add = async (...args: [string, any, any]) => {
      order.push('add');
      return add(...args);
    };

    const res = await app.inject({ method: 'POST', url: `/api/v1/jobs/${JOB_ID}/retry` });

    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.json(), { jobId: JOB_ID, status: 'queued' });
    assert.deepEqual(order, ['remove', 'add']);
    assert.deepEqual(queue.added[0].opts, { jobId: JOB_ID, priority: 10, attempts: 3 });
  });
});

describe('GET /api/v1/workers', () => {
  it('returns the worker list', async () => {
    const workers = [{ id: 'w1', status: 'online' }];
    const { app } = await setup([{ rows: workers }]);
    const res = await app.inject('/api/v1/workers');
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.json(), { workers });
  });
});
