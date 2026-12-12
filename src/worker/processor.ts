import crypto from 'crypto';
import { Job, UnrecoverableError } from 'bullmq';
import {
  JobData,
  JobHandlerDefinition,
  JobHandlerContext,
  JobResult,
  WebhookDeliveryDeps,
  WebhookEvent,
  WebhookJobData,
  WorkerDeps,
} from '../interfaces/job';
import { logger } from '../logger';
import { assertSafeWebhookUrl } from '../security/webhook-url';

const WEBHOOK_TIMEOUT_MS = 10000;
const DEFAULT_JOB_TIMEOUT_MS = 5 * 60 * 1000;

async function runWithTimeout(
  definition: JobHandlerDefinition,
  payload: Record<string, unknown>,
  ctx: Omit<JobHandlerContext, 'signal'>
): Promise<unknown> {
  const timeoutMs = definition.timeoutMs ?? DEFAULT_JOB_TIMEOUT_MS;
  const controller = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  const timedOut = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      const err = new Error(`Job timed out after ${timeoutMs}ms`);
      controller.abort(err);
      reject(err);
    }, timeoutMs);
  });
  try {
    return await Promise.race([
      definition.handler(payload, { ...ctx, signal: controller.signal }),
      timedOut,
    ]);
  } finally {
    clearTimeout(timer);
  }
}

export function createJobHandlers({ pool, webhookQueue, workerId, handlers }: WorkerDeps) {
  async function enqueueWebhook(
    jobId: string,
    webhookUrl: string,
    event: WebhookEvent,
    data: Record<string, unknown>
  ): Promise<void> {
    const deliveryId = crypto.randomUUID();
    const body = JSON.stringify({
      event,
      jobId,
      deliveryId,
      timestamp: new Date().toISOString(),
      data,
    });
    const payload: WebhookJobData = { deliveryId, jobId, webhookUrl, event, body };
    await webhookQueue.add(event, payload, { jobId: deliveryId });
  }

  async function processJob(job: Job<JobData>): Promise<JobResult> {
    const startMs = Date.now();
    const { jobId, type, payload } = job.data;
    const attemptNumber = job.attemptsMade + 1;

    const { rowCount } = await pool.query(
      `UPDATE jobs SET status = 'active', started_at = COALESCE(started_at, NOW()), attempts_made = $2, updated_at = NOW()
       WHERE id = $1 AND status <> 'cancelled'`,
      [jobId, attemptNumber]
    );
    if (rowCount === 0) {
      return { skipped: true, reason: 'cancelled' };
    }

    const definition = handlers[type];
    if (!definition) {
      throw new UnrecoverableError(`No handler registered for job type "${type}"`);
    }

    const result = await runWithTimeout(definition, payload ?? {}, {
      jobId,
      attempt: attemptNumber,
    });

    const durationMs = Date.now() - startMs;
    await pool.query(
      `INSERT INTO job_attempts (job_id, attempt_number, worker_id, status, duration_ms)
       VALUES ($1, $2, $3, 'completed', $4)`,
      [jobId, attemptNumber, workerId, durationMs]
    );

    return { processed: true, durationMs, result };
  }

  async function onCompleted(job: Job<JobData>): Promise<void> {
    try {
      const { jobId, webhookUrl } = job.data;
      const returnvalue = job.returnvalue as JobResult | undefined;
      if (returnvalue?.skipped) return;
      const result = returnvalue?.result ?? null;
      const { rowCount } = await pool.query(
        `UPDATE jobs SET status = 'completed', result = $2, completed_at = NOW(), updated_at = NOW()
         WHERE id = $1 AND status <> 'cancelled'`,
        [jobId, JSON.stringify(result)]
      );
      if (rowCount && webhookUrl) {
        await enqueueWebhook(jobId, webhookUrl, 'job.completed', { result });
      }
    } catch (err) {
      logger.error({ err, jobId: job.data.jobId }, 'Completed handler failed');
    }
  }

  async function onFailed(job: Job<JobData>, err: Error): Promise<void> {
    try {
      const { jobId, webhookUrl } = job.data;
      const isFinalAttempt =
        err instanceof UnrecoverableError || job.attemptsMade >= (job.opts.attempts || 1);

      await pool.query(
        `INSERT INTO job_attempts (job_id, attempt_number, worker_id, status, error_message)
         VALUES ($1, $2, $3, 'failed', $4)`,
        [jobId, job.attemptsMade, workerId, err.message]
      );

      const { rowCount } = await pool.query(
        `UPDATE jobs SET status = $2, last_error = $3, failed_at = CASE WHEN $2 = 'failed' THEN NOW() ELSE NULL END, updated_at = NOW()
         WHERE id = $1 AND status <> 'cancelled'`,
        [jobId, isFinalAttempt ? 'failed' : 'retrying', err.message]
      );

      if (rowCount && isFinalAttempt && webhookUrl) {
        await enqueueWebhook(jobId, webhookUrl, 'job.failed', { error: err.message });
      }
    } catch (handlerErr) {
      logger.error({ err: handlerErr, jobId: job.data.jobId }, 'Failed handler failed');
    }
  }

  return { processJob, onCompleted, onFailed };
}

export function createWebhookDeliverer({ pool, fetch, secret, maxAttempts }: WebhookDeliveryDeps) {
  async function record(
    data: WebhookJobData,
    attempt: number,
    status: 'delivered' | 'retrying' | 'failed',
    httpStatus: number | null,
    error: string | null
  ): Promise<void> {
    await pool.query(
      `INSERT INTO webhook_deliveries (id, job_id, target_url, event, http_status, attempts, status, last_error)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
       ON CONFLICT (id) DO UPDATE SET http_status = EXCLUDED.http_status, attempts = EXCLUDED.attempts,
         status = EXCLUDED.status, last_error = EXCLUDED.last_error`,
      [data.deliveryId, data.jobId, data.webhookUrl, data.event, httpStatus, attempt, status, error]
    );
  }

  return async function deliverWebhook(job: Job<WebhookJobData>): Promise<{ status: number }> {
    const data = job.data;
    const attempt = job.attemptsMade + 1;
    const isFinal = attempt >= (job.opts.attempts ?? maxAttempts);

    try {
      await assertSafeWebhookUrl(data.webhookUrl);
    } catch (err) {
      const message = (err as Error).message;
      await record(data, attempt, 'failed', null, message);
      throw new UnrecoverableError(message);
    }

    const signature = crypto.createHmac('sha256', secret).update(data.body).digest('hex');

    let res: Response;
    try {
      res = await fetch(data.webhookUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Webhook-Id': data.deliveryId,
          'X-Webhook-Signature': `sha256=${signature}`,
        },
        body: data.body,
        redirect: 'manual',
        signal: AbortSignal.timeout(WEBHOOK_TIMEOUT_MS),
      });
    } catch (err) {
      await record(data, attempt, isFinal ? 'failed' : 'retrying', null, (err as Error).message);
      throw err;
    }

    if (res.ok) {
      await record(data, attempt, 'delivered', res.status, null);
      return { status: res.status };
    }

    const message = `Webhook endpoint returned HTTP ${res.status}`;
    await record(data, attempt, isFinal ? 'failed' : 'retrying', res.status, message);
    throw new Error(message);
  };
}
