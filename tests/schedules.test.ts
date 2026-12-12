import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import Fastify from 'fastify';
import { scheduleRoutes } from '../src/api/routes/schedules';
import { nextRunAt } from '../src/jobs/cron';
import { createScheduleTicker } from '../src/worker/schedules';
import { fakePool, fakeQueue, fakeSchedulesQueue } from './helpers/fakes';

async function setup(responses: { rows: any[]; rowCount?: number }[] = []) {
  const pool = fakePool(responses);
  const schedulesQueue = fakeSchedulesQueue();
  const app = Fastify();
  await app.register(scheduleRoutes, { pool, schedulesQueue } as any);
  return { app, pool, schedulesQueue };
}

const put = (app: Awaited<ReturnType<typeof setup>>['app'], name: string, payload: object) =>
  app.inject({ method: 'PUT', url: `/api/v1/schedules/${name}`, payload });

describe('nextRunAt', () => {
  it('returns the next run in the given timezone', () => {
    const next = nextRunAt('0 3 * * *', 'Asia/Kolkata');
    assert.equal(next.getUTCHours(), 21);
    assert.equal(next.getUTCMinutes(), 30);
  });

  it('rejects bad expressions and bad timezones with a clear message', () => {
    assert.throws(() => nextRunAt('not a cron'), /Invalid cron expression/);
    assert.throws(() => nextRunAt('61 * * * *'), /Invalid cron expression/);
    assert.throws(() => nextRunAt('0 3 * * *', 'Mars/Base'), /timezone "Mars\/Base"/);
  });
});

describe('PUT /api/v1/schedules/:name', () => {
  it('saves the schedule and registers it with BullMQ', async () => {
    const { app, pool, schedulesQueue } = await setup([{ rows: [{ name: 'nightly' }] }]);
    const res = await put(app, 'nightly', {
      type: 'demo.echo',
      cronExpression: '0 3 * * *',
      timezone: 'Asia/Kolkata',
    });

    assert.equal(res.statusCode, 200);
    assert.match(pool.calls[0].sql, /ON CONFLICT \(name\) DO UPDATE/);
    assert.deepEqual(schedulesQueue.upserts[0].slice(0, 2), [
      'nightly',
      { pattern: '0 3 * * *', tz: 'Asia/Kolkata' },
    ]);
  });

  it('removes the BullMQ scheduler when paused', async () => {
    const { app, schedulesQueue } = await setup([{ rows: [{ name: 'nightly' }] }]);
    await put(app, 'nightly', { type: 'demo.echo', cronExpression: '0 3 * * *', isActive: false });
    assert.equal(schedulesQueue.upserts.length, 0);
    assert.deepEqual(schedulesQueue.removed, ['nightly']);
  });

  it('returns 400 for a bad cron, bad timezone, unknown type, private webhook or bad name', async () => {
    const { app, pool, schedulesQueue } = await setup();
    const bad = [
      ['nightly', { type: 'demo.echo', cronExpression: 'nope' }],
      ['nightly', { type: 'demo.echo', cronExpression: '0 3 * * *', timezone: 'Mars/Base' }],
      ['nightly', { type: 'no.such.type', cronExpression: '0 3 * * *' }],
      [
        'nightly',
        { type: 'demo.echo', cronExpression: '0 3 * * *', webhookUrl: 'http://10.0.0.1/' },
      ],
      ['bad name!', { type: 'demo.echo', cronExpression: '0 3 * * *' }],
    ] as const;
    for (const [name, body] of bad) {
      const res = await put(app, encodeURIComponent(name), body);
      assert.equal(res.statusCode, 400, JSON.stringify(body));
    }
    assert.equal(pool.calls.length, 0);
    assert.equal(schedulesQueue.upserts.length, 0);
  });
});

describe('GET and DELETE /api/v1/schedules', () => {
  it('lists schedules', async () => {
    const { app } = await setup([{ rows: [{ name: 'a' }, { name: 'b' }] }]);
    const res = await app.inject('/api/v1/schedules');
    assert.deepEqual(res.json(), { schedules: [{ name: 'a' }, { name: 'b' }] });
  });

  it('deletes the row and the BullMQ scheduler', async () => {
    const { app, schedulesQueue } = await setup([{ rows: [], rowCount: 1 }]);
    const res = await app.inject({ method: 'DELETE', url: '/api/v1/schedules/nightly' });
    assert.equal(res.statusCode, 204);
    assert.deepEqual(schedulesQueue.removed, ['nightly']);
  });

  it('returns 404 for an unknown schedule', async () => {
    const { app } = await setup([{ rows: [], rowCount: 0 }]);
    const res = await app.inject({ method: 'DELETE', url: '/api/v1/schedules/nope' });
    assert.equal(res.statusCode, 404);
  });
});

describe('schedule tick', () => {
  const schedule = {
    name: 'nightly',
    type: 'demo.echo',
    payload: { a: 1 },
    priority: 5,
    max_attempts: 2,
    webhook_url: null,
    cron_expression: '0 3 * * *',
    timezone: 'UTC',
  };
  const created = {
    id: '11111111-1111-4111-8111-111111111111',
    status: 'queued',
    created_at: 'now',
  };

  it('creates a normal job from the schedule and records the run', async () => {
    const pool = fakePool([{ rows: [schedule] }, { rows: [created] }, { rows: [] }]);
    const queue = fakeQueue();
    const tick = createScheduleTicker({ pool, queue } as any);

    const result = await tick({ data: { name: 'nightly' } } as any);

    assert.deepEqual(result, { jobId: created.id, status: 'queued', createdAt: 'now' });
    assert.equal(queue.added[0].name, 'demo.echo');
    assert.deepEqual(queue.added[0].opts, {
      jobId: created.id,
      priority: 5,
      attempts: 2,
      delay: undefined,
    });
    assert.match(pool.calls[2].sql, /last_run_at = NOW\(\)/);
    assert.match(pool.calls[2].sql, /last_error = NULL/);
    assert.equal(pool.calls[2].params?.[2], created.id);
    assert.ok((pool.calls[2].params?.[1] as Date) > new Date());
  });

  it('still moves next_run_at forward and saves the error when the tick fails', async () => {
    const pool = fakePool([{ rows: [schedule] }, { rows: [created] }, { rows: [] }, { rows: [] }]);
    const queue = fakeQueue();
    queue.failAdd = new Error('redis down');
    const tick = createScheduleTicker({ pool, queue } as any);

    await assert.rejects(tick({ data: { name: 'nightly' } } as any), /redis down/);

    const update = pool.calls.at(-1)!;
    assert.match(update.sql, /last_run_at = NOW\(\), next_run_at = \$2, last_error = \$3/);
    assert.equal(update.params?.[0], 'nightly');
    assert.ok((update.params?.[1] as Date) > new Date());
    assert.equal(update.params?.[2], 'redis down');
  });

  it('still throws the original error if saving the failure also fails', async () => {
    const pool = fakePool([{ rows: [schedule] }]);
    const queue = fakeQueue();
    const tick = createScheduleTicker({ pool, queue } as any);
    const query = pool.query;
    let call = 0;
    pool.query = async (sql: string, params?: unknown[]) => {
      call++;
      if (call === 1) return query(sql, params);
      throw new Error('db down');
    };

    await assert.rejects(tick({ data: { name: 'nightly' } } as any), /db down/);
  });

  it('skips a deleted or paused schedule', async () => {
    const pool = fakePool([{ rows: [] }]);
    const queue = fakeQueue();
    const tick = createScheduleTicker({ pool, queue } as any);

    assert.deepEqual(await tick({ data: { name: 'gone' } } as any), { skipped: true });
    assert.equal(queue.added.length, 0);
  });
});
