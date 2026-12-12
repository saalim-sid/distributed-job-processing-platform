import { CreatedJob, CreateJobDeps, CreateJobInput, JobData } from '../interfaces/job';

export async function createJob(
  { pool, queue }: CreateJobDeps,
  input: CreateJobInput
): Promise<CreatedJob> {
  const { type, payload, priority, maxAttempts, delayMs, webhookUrl } = input;
  const scheduledFor = delayMs > 0 ? new Date(Date.now() + delayMs) : null;

  const { rows } = await pool.query(
    `INSERT INTO jobs (type, payload, priority, max_attempts, scheduled_for, webhook_url, status)
     VALUES ($1, $2, $3, $4, $5, $6, 'queued')
     RETURNING id, status, created_at`,
    [type, JSON.stringify(payload), priority, maxAttempts, scheduledFor, webhookUrl]
  );
  const record = rows[0];

  const data: JobData = { jobId: record.id, type, payload, webhookUrl };
  try {
    await queue.add(type, data, {
      jobId: record.id,
      priority,
      attempts: maxAttempts,
      delay: delayMs > 0 ? delayMs : undefined,
    });
  } catch (err) {
    await pool.query(
      `UPDATE jobs SET status = 'failed', last_error = $2, failed_at = NOW(), updated_at = NOW() WHERE id = $1`,
      [record.id, `Enqueue failed: ${(err as Error).message}`]
    );
    throw err;
  }

  return { jobId: record.id, status: record.status, createdAt: record.created_at };
}
