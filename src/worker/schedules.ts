import { Job } from 'bullmq';
import { createJob } from '../jobs/create-job';
import { nextRunAt } from '../jobs/cron';
import { CreatedJob, CreateJobDeps, ScheduleTickData } from '../interfaces/job';

export function createScheduleTicker(deps: CreateJobDeps) {
  return async function runScheduleTick(
    job: Job<ScheduleTickData>
  ): Promise<CreatedJob | { skipped: true }> {
    const { name } = job.data;
    const { rows } = await deps.pool.query(
      'SELECT * FROM scheduled_jobs WHERE name = $1 AND is_active = TRUE',
      [name]
    );
    const schedule = rows[0];
    if (!schedule) return { skipped: true };

    const nextRun = nextRunAt(schedule.cron_expression, schedule.timezone);

    try {
      const created = await createJob(deps, {
        type: schedule.type,
        payload: schedule.payload ?? {},
        priority: schedule.priority,
        maxAttempts: schedule.max_attempts,
        delayMs: 0,
        webhookUrl: schedule.webhook_url,
      });
      await deps.pool.query(
        `UPDATE scheduled_jobs SET last_run_at = NOW(), next_run_at = $2, last_job_id = $3, last_error = NULL
         WHERE name = $1`,
        [name, nextRun, created.jobId]
      );
      return created;
    } catch (err) {
      await deps.pool
        .query(
          `UPDATE scheduled_jobs SET last_run_at = NOW(), next_run_at = $2, last_error = $3
           WHERE name = $1`,
          [name, nextRun, (err as Error).message]
        )
        .catch(() => undefined);
      throw err;
    }
  };
}
