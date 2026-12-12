import { FastifyInstance } from 'fastify';
import { nextRunAt } from '../../jobs/cron';
import { assertSafeWebhookUrl } from '../../security/webhook-url';
import { JOB_TYPES } from '../../worker/handlers';
import { ScheduleBody, ScheduleNameParams, ScheduleRouteDeps } from '../../interfaces/job';

const nameParamsSchema = {
  type: 'object',
  required: ['name'],
  properties: { name: { type: 'string', pattern: '^[a-zA-Z0-9._-]{1,150}$' } },
} as const;

const scheduleBodySchema = {
  type: 'object',
  required: ['type', 'cronExpression'],
  additionalProperties: false,
  properties: {
    type: { type: 'string', enum: JOB_TYPES },
    cronExpression: { type: 'string', minLength: 1, maxLength: 100 },
    timezone: { type: 'string', minLength: 1, maxLength: 64, default: 'UTC' },
    payload: { type: 'object', default: {} },
    priority: { type: 'integer', minimum: 0, maximum: 2097152, default: 10 },
    maxAttempts: { type: 'integer', minimum: 1, maximum: 50, default: 3 },
    webhookUrl: { type: 'string', format: 'uri', pattern: '^https?://', maxLength: 2048 },
    isActive: { type: 'boolean', default: true },
  },
} as const;

const SCHEDULE_COLUMNS = `name, type, payload, cron_expression, timezone, priority, max_attempts,
  webhook_url, is_active, last_run_at, next_run_at, last_job_id, last_error, created_at, updated_at`;

export async function scheduleRoutes(
  fastify: FastifyInstance,
  { pool, schedulesQueue }: ScheduleRouteDeps
): Promise<void> {
  fastify.put<{ Params: ScheduleNameParams; Body: ScheduleBody }>(
    '/api/v1/schedules/:name',
    { schema: { params: nameParamsSchema, body: scheduleBodySchema } },
    async (request, reply) => {
      const { name } = request.params;
      const {
        type,
        cronExpression,
        timezone = 'UTC',
        payload = {},
        priority = 10,
        maxAttempts = 3,
        webhookUrl = null,
        isActive = true,
      } = request.body;

      let nextRun: Date;
      try {
        nextRun = nextRunAt(cronExpression, timezone);
        if (webhookUrl) await assertSafeWebhookUrl(webhookUrl);
      } catch (err) {
        return reply.code(400).send({ error: (err as Error).message });
      }

      const { rows } = await pool.query(
        `INSERT INTO scheduled_jobs (name, type, payload, cron_expression, timezone, priority, max_attempts, webhook_url, is_active, next_run_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
         ON CONFLICT (name) DO UPDATE SET type = EXCLUDED.type, payload = EXCLUDED.payload,
           cron_expression = EXCLUDED.cron_expression, timezone = EXCLUDED.timezone,
           priority = EXCLUDED.priority, max_attempts = EXCLUDED.max_attempts,
           webhook_url = EXCLUDED.webhook_url, is_active = EXCLUDED.is_active,
           next_run_at = EXCLUDED.next_run_at, updated_at = NOW()
         RETURNING ${SCHEDULE_COLUMNS}`,
        [
          name,
          type,
          JSON.stringify(payload),
          cronExpression,
          timezone,
          priority,
          maxAttempts,
          webhookUrl,
          isActive,
          isActive ? nextRun : null,
        ]
      );

      if (isActive) {
        await schedulesQueue.upsertJobScheduler(
          name,
          { pattern: cronExpression, tz: timezone },
          { name: 'tick', data: { name }, opts: { removeOnComplete: 100, removeOnFail: 100 } }
        );
      } else {
        await schedulesQueue.removeJobScheduler(name);
      }

      return rows[0];
    }
  );

  fastify.get('/api/v1/schedules', async () => {
    const { rows } = await pool.query(
      `SELECT ${SCHEDULE_COLUMNS} FROM scheduled_jobs ORDER BY name`
    );
    return { schedules: rows };
  });

  fastify.delete<{ Params: ScheduleNameParams }>(
    '/api/v1/schedules/:name',
    { schema: { params: nameParamsSchema } },
    async (request, reply) => {
      const { name } = request.params;
      const { rowCount } = await pool.query('DELETE FROM scheduled_jobs WHERE name = $1', [name]);
      await schedulesQueue.removeJobScheduler(name);
      if (!rowCount) return reply.code(404).send({ error: 'Schedule not found' });
      return reply.code(204).send();
    }
  );
}
