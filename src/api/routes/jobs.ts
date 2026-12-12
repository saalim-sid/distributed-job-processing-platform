import { FastifyInstance } from 'fastify';
import { tenantId } from '../../auth/api-key';
import { env } from '../../config/env';
import { assertSafeWebhookUrl } from '../../security/webhook-url';
import { createJob } from '../../jobs/create-job';
import { JOB_TYPES } from '../../worker/handlers';
import {
  CreateJobBody,
  JobData,
  JobIdParams,
  JobRouteDeps,
  ListJobsQuery,
} from '../../interfaces/job';

const IDEMPOTENCY_TTL_SEC = 86400;
const IDEMPOTENCY_PENDING = '__pending__';

const JOB_STATUSES = ['queued', 'active', 'retrying', 'completed', 'failed', 'cancelled'];

const idParamsSchema = {
  type: 'object',
  required: ['id'],
  properties: { id: { type: 'string', format: 'uuid' } },
} as const;

const createJobSchema = {
  headers: {
    type: 'object',
    properties: {
      'idempotency-key': { type: 'string', minLength: 1, maxLength: 255 },
    },
  },
  body: {
    type: 'object',
    required: ['type'],
    additionalProperties: false,
    properties: {
      type: { type: 'string', enum: JOB_TYPES },
      payload: { type: 'object', default: {} },
      priority: { type: 'integer', minimum: 0, maximum: 2097152, default: 10 },
      maxAttempts: { type: 'integer', minimum: 1, maximum: 50, default: 3 },
      delayMs: { type: 'integer', minimum: 0, default: 0 },
      webhookUrl: { type: 'string', format: 'uri', pattern: '^https?://', maxLength: 2048 },
    },
  },
} as const;

const listJobsSchema = {
  querystring: {
    type: 'object',
    properties: {
      status: { type: 'string', enum: JOB_STATUSES },
      limit: { type: 'integer', minimum: 1, maximum: 100, default: 50 },
      offset: { type: 'integer', minimum: 0, default: 0 },
    },
  },
} as const;

export async function jobRoutes(
  fastify: FastifyInstance,
  { pool, queue: jobQueue, redis: redisConnection }: JobRouteDeps
): Promise<void> {
  fastify.post<{ Body: CreateJobBody }>(
    '/api/v1/jobs',
    { schema: createJobSchema },
    async (request, reply) => {
      const {
        type,
        payload = {},
        priority = 10,
        maxAttempts = 3,
        delayMs = 0,
        webhookUrl = null,
      } = request.body;

      if (webhookUrl) {
        try {
          await assertSafeWebhookUrl(webhookUrl);
        } catch (err) {
          return reply.code(400).send({ error: (err as Error).message });
        }
      }

      const idempotencyHeader = request.headers['idempotency-key'] as string | undefined;
      const idempotencyKey = idempotencyHeader
        ? `idempotency:${tenantId(request)}:${idempotencyHeader}`
        : null;

      if (idempotencyKey) {
        const reserved = await redisConnection.set(
          idempotencyKey,
          IDEMPOTENCY_PENDING,
          'EX',
          IDEMPOTENCY_TTL_SEC,
          'NX'
        );
        if (!reserved) {
          const cached = await redisConnection.get(idempotencyKey);
          if (!cached || cached === IDEMPOTENCY_PENDING) {
            return reply
              .code(409)
              .send({ error: 'A request with this Idempotency-Key is still in progress' });
          }
          return reply.code(200).send(JSON.parse(cached));
        }
      }

      try {
        const responseBody = await createJob(
          { pool, queue: jobQueue },
          { type, payload, priority, maxAttempts, delayMs, webhookUrl }
        );

        if (idempotencyKey) {
          await redisConnection.set(
            idempotencyKey,
            JSON.stringify(responseBody),
            'EX',
            IDEMPOTENCY_TTL_SEC
          );
        }

        return reply.code(201).send(responseBody);
      } catch (err) {
        if (idempotencyKey) await redisConnection.del(idempotencyKey).catch(() => undefined);
        throw err;
      }
    }
  );

  fastify.get<{ Params: JobIdParams }>(
    '/api/v1/jobs/:id',
    { schema: { params: idParamsSchema } },
    async (request, reply) => {
      const { id } = request.params;
      const jobRes = await pool.query('SELECT * FROM jobs WHERE id = $1', [id]);
      if (jobRes.rows.length === 0) {
        return reply.code(404).send({ error: 'Job not found' });
      }

      const attemptsRes = await pool.query(
        'SELECT * FROM job_attempts WHERE job_id = $1 ORDER BY created_at ASC',
        [id]
      );

      return { job: jobRes.rows[0], attempts: attemptsRes.rows };
    }
  );

  fastify.get<{ Querystring: ListJobsQuery }>(
    '/api/v1/jobs',
    { schema: listJobsSchema },
    async (request) => {
      const { status, limit = 50, offset = 0 } = request.query;
      const { rows } = await pool.query(
        `SELECT * FROM jobs WHERE ($1::text IS NULL OR status = $1)
         ORDER BY created_at DESC LIMIT $2 OFFSET $3`,
        [status ?? null, limit, offset]
      );
      return { jobs: rows, limit, offset };
    }
  );

  fastify.post<{ Params: JobIdParams }>(
    '/api/v1/jobs/:id/cancel',
    { schema: { params: idParamsSchema } },
    async (request, reply) => {
      const { id } = request.params;
      const { rows } = await pool.query(
        `UPDATE jobs SET status = 'cancelled', updated_at = NOW()
         WHERE id = $1 AND status IN ('queued', 'retrying')
         RETURNING id, status`,
        [id]
      );

      if (rows.length === 0) {
        return reply.code(404).send({ error: 'Job not found or cannot be cancelled' });
      }

      const bullJob = await jobQueue.getJob(id);
      await bullJob?.remove().catch((err) => {
        request.log.warn({ err, id }, 'Could not remove job from queue, worker will skip it');
      });

      return rows[0];
    }
  );

  fastify.post<{ Params: JobIdParams }>(
    '/api/v1/jobs/:id/retry',
    { schema: { params: idParamsSchema } },
    async (request, reply) => {
      const { id } = request.params;
      const { rows } = await pool.query(
        `UPDATE jobs SET status = 'queued', last_error = NULL, failed_at = NULL, attempts_made = 0, updated_at = NOW()
         WHERE id = $1 AND status = 'failed'
         RETURNING *`,
        [id]
      );

      if (rows.length === 0) {
        return reply.code(404).send({ error: 'Failed job not found' });
      }
      const job = rows[0];

      const oldBullJob = await jobQueue.getJob(id);
      await oldBullJob?.remove();

      const data: JobData = {
        jobId: job.id,
        type: job.type,
        payload: job.payload,
        webhookUrl: job.webhook_url,
      };
      await jobQueue.add(job.type, data, {
        jobId: job.id,
        priority: job.priority,
        attempts: job.max_attempts,
      });

      return { jobId: job.id, status: 'queued' };
    }
  );

  fastify.get('/api/v1/workers', async () => {
    const { rows } = await pool.query(
      `SELECT id, queue_name, concurrency, active_jobs, last_heartbeat, started_at,
              CASE WHEN last_heartbeat < NOW() - make_interval(secs => $1) THEN 'offline' ELSE status END AS status
       FROM workers ORDER BY last_heartbeat DESC`,
      [env.workerStaleSeconds]
    );
    return { workers: rows };
  });
}
