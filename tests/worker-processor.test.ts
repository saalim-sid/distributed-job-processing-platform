import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'crypto';
import { UnrecoverableError } from 'bullmq';
import { createJobHandlers, createWebhookDeliverer } from '../src/worker/processor';
import { fakePool, fakeQueue } from './helpers/fakes';

const JOB_ID = '11111111-1111-4111-8111-111111111111';
const SECRET = 'test-secret';

function fakeJob(data: Record<string, unknown>, extra: Record<string, unknown> = {}) {
  return { id: 'bull-1', data, attemptsMade: 0, opts: { attempts: 3 }, ...extra } as any;
}

const registry = {
  'test.ok': { handler: async (payload: Record<string, unknown>) => ({ got: payload }) },
  'test.fail': {
    handler: async () => {
      throw new Error('Simulated failure');
    },
  },
  'test.slow': {
    timeoutMs: 20,
    handler: () => new Promise((resolve) => setTimeout(resolve, 1000).unref()),
  },
};

function handlers(responses: { rows: any[]; rowCount?: number }[] = []) {
  const pool = fakePool(responses);
  const webhookQueue = fakeQueue();
  const h = createJobHandlers({ pool, webhookQueue, workerId: 'w1', handlers: registry } as any);
  return { ...h, pool, webhookQueue };
}

describe('processJob', () => {
  it('runs the registered handler and records a completed attempt', async () => {
    const { processJob, pool } = handlers([{ rows: [], rowCount: 1 }]);
    const result = await processJob(fakeJob({ jobId: JOB_ID, type: 'test.ok', payload: { a: 1 } }));

    assert.equal(result.processed, true);
    assert.deepEqual(result.result, { got: { a: 1 } });
    assert.match(pool.calls[0].sql, /status = 'active'/);
    assert.deepEqual(pool.calls[0].params, [JOB_ID, 1]);
    assert.match(pool.calls[1].sql, /INSERT INTO job_attempts/);
  });

  it('skips a job that was cancelled', async () => {
    const { processJob, pool } = handlers([{ rows: [], rowCount: 0 }]);
    const result = await processJob(fakeJob({ jobId: JOB_ID, type: 'test.ok', payload: {} }));

    assert.deepEqual(result, { skipped: true, reason: 'cancelled' });
    assert.equal(pool.calls.length, 1);
  });

  it('throws so BullMQ retries a failing job', async () => {
    const { processJob } = handlers([{ rows: [], rowCount: 1 }]);
    await assert.rejects(
      processJob(fakeJob({ jobId: JOB_ID, type: 'test.fail', payload: {} })),
      /Simulated failure/
    );
  });

  it('fails without retry when no handler exists for the type', async () => {
    const { processJob } = handlers([{ rows: [], rowCount: 1 }]);
    await assert.rejects(
      processJob(fakeJob({ jobId: JOB_ID, type: 'no.such.type', payload: {} })),
      (err: unknown) => err instanceof UnrecoverableError
    );
  });

  it('fails a handler that runs past its timeout', async () => {
    const { processJob } = handlers([{ rows: [], rowCount: 1 }]);
    await assert.rejects(
      processJob(fakeJob({ jobId: JOB_ID, type: 'test.slow', payload: {} })),
      /timed out after 20ms/
    );
  });
});

describe('onCompleted', () => {
  it('saves the result, marks the job completed and queues a webhook', async () => {
    const { onCompleted, pool, webhookQueue } = handlers([{ rows: [], rowCount: 1 }]);
    await onCompleted(
      fakeJob(
        { jobId: JOB_ID, webhookUrl: 'https://example.com/hook' },
        { returnvalue: { processed: true, result: { sent: 1 } } }
      )
    );

    assert.deepEqual(pool.calls[0].params, [JOB_ID, JSON.stringify({ sent: 1 })]);
    assert.equal(webhookQueue.added.length, 1);
    const { data, opts } = webhookQueue.added[0];
    assert.equal(data.event, 'job.completed');
    assert.equal(opts.jobId, data.deliveryId);
    assert.deepEqual(JSON.parse(data.body).data, { result: { sent: 1 } });
  });

  it('does nothing for a job the processor skipped', async () => {
    const { onCompleted, pool } = handlers();
    await onCompleted(fakeJob({ jobId: JOB_ID }, { returnvalue: { skipped: true } }));
    assert.equal(pool.calls.length, 0);
  });

  it('sends no webhook when the job was cancelled', async () => {
    const { onCompleted, webhookQueue } = handlers([{ rows: [], rowCount: 0 }]);
    await onCompleted(fakeJob({ jobId: JOB_ID, webhookUrl: 'https://example.com/hook' }));
    assert.equal(webhookQueue.added.length, 0);
  });

  it('never throws, even when the database is down', async () => {
    const { onCompleted, pool } = handlers();
    pool.query = async () => {
      throw new Error('db down');
    };
    await onCompleted(fakeJob({ jobId: JOB_ID }));
  });
});

describe('onFailed', () => {
  it('marks the job retrying when attempts remain, with no webhook', async () => {
    const { onFailed, pool, webhookQueue } = handlers([{ rows: [] }, { rows: [], rowCount: 1 }]);
    await onFailed(
      fakeJob({ jobId: JOB_ID, webhookUrl: 'https://example.com/hook' }, { attemptsMade: 1 }),
      new Error('boom')
    );

    assert.deepEqual(pool.calls[1].params, [JOB_ID, 'retrying', 'boom']);
    assert.equal(webhookQueue.added.length, 0);
  });

  it('marks the job failed on the last attempt and queues a job.failed webhook', async () => {
    const { onFailed, pool, webhookQueue } = handlers([{ rows: [] }, { rows: [], rowCount: 1 }]);
    await onFailed(
      fakeJob({ jobId: JOB_ID, webhookUrl: 'https://example.com/hook' }, { attemptsMade: 3 }),
      new Error('boom')
    );

    assert.deepEqual(pool.calls[1].params, [JOB_ID, 'failed', 'boom']);
    assert.equal(webhookQueue.added[0].data.event, 'job.failed');
  });

  it('treats an UnrecoverableError as final on the first attempt', async () => {
    const { onFailed, pool } = handlers([{ rows: [] }, { rows: [], rowCount: 1 }]);
    await onFailed(fakeJob({ jobId: JOB_ID }, { attemptsMade: 1 }), new UnrecoverableError('bad'));
    assert.equal(pool.calls[1].params?.[1], 'failed');
  });
});

describe('deliverWebhook', () => {
  const body = JSON.stringify({ event: 'job.completed', jobId: JOB_ID });
  const data = {
    deliveryId: '33333333-3333-4333-8333-333333333333',
    jobId: JOB_ID,
    webhookUrl: 'https://1.1.1.1/hook',
    event: 'job.completed',
    body,
  };

  function deliverer(status: number | Error) {
    const pool = fakePool();
    const sent: { url: string; init: RequestInit }[] = [];
    const fetchFn = (async (url: string, init: RequestInit) => {
      sent.push({ url, init });
      if (status instanceof Error) throw status;
      return new Response(null, { status });
    }) as unknown as typeof fetch;
    const deliver = createWebhookDeliverer({
      pool,
      fetch: fetchFn,
      secret: SECRET,
      maxAttempts: 5,
    } as any);
    return { deliver, pool, sent };
  }

  it('signs the body with HMAC and records a delivered row', async () => {
    const { deliver, pool, sent } = deliverer(200);
    await deliver(fakeJob(data, { opts: { attempts: 5 } }));

    const expected = crypto.createHmac('sha256', SECRET).update(body).digest('hex');
    const headers = sent[0].init.headers as Record<string, string>;
    assert.equal(headers['X-Webhook-Signature'], `sha256=${expected}`);
    assert.equal(headers['X-Webhook-Id'], data.deliveryId);
    assert.equal(sent[0].init.redirect, 'manual');
    assert.deepEqual(pool.calls[0].params?.slice(4), [200, 1, 'delivered', null]);
  });

  it('throws on a 5xx so BullMQ retries, and records retrying', async () => {
    const { deliver, pool } = deliverer(503);
    await assert.rejects(deliver(fakeJob(data, { opts: { attempts: 5 } })), /HTTP 503/);
    assert.equal(pool.calls[0].params?.[6], 'retrying');
  });

  it('records failed on the last attempt', async () => {
    const { deliver, pool } = deliverer(new Error('timeout'));
    await assert.rejects(deliver(fakeJob(data, { attemptsMade: 4, opts: { attempts: 5 } })));
    assert.deepEqual(pool.calls[0].params?.slice(5), [5, 'failed', 'timeout']);
  });

  it('refuses private targets without retrying', async () => {
    const { deliver, sent } = deliverer(200);
    await assert.rejects(
      deliver(fakeJob({ ...data, webhookUrl: 'http://127.0.0.1/hook' })),
      (err: unknown) => err instanceof UnrecoverableError
    );
    assert.equal(sent.length, 0);
  });
});
