import { CleanupResult, WorkerDeps } from '../interfaces/job';

const BATCH_SIZE = 1000;

export async function cleanupOldData(
  pool: WorkerDeps['pool'],
  retentionDays: number,
  batchSize: number = BATCH_SIZE
): Promise<CleanupResult> {
  let jobs = 0;
  for (;;) {
    const { rowCount } = await pool.query(
      `DELETE FROM jobs WHERE id IN (
         SELECT id FROM jobs
         WHERE status IN ('completed', 'failed', 'cancelled')
           AND updated_at < NOW() - make_interval(days => $1)
         LIMIT $2
       )`,
      [retentionDays, batchSize]
    );
    jobs += rowCount ?? 0;
    if ((rowCount ?? 0) < batchSize) break;
  }

  const { rowCount: workers } = await pool.query(
    `DELETE FROM workers WHERE last_heartbeat < NOW() - INTERVAL '1 day'`
  );

  return { jobs, workers: workers ?? 0 };
}
