import os from 'os';
import { Queue, Worker } from 'bullmq';
import Redis from 'ioredis';
import { assertProductionConfig, env } from '../config/env';
import { pool } from '../db/pool';
import {
  DEFAULT_QUEUE_NAME,
  MAINTENANCE_QUEUE_NAME,
  SCHEDULES_QUEUE_NAME,
  WEBHOOK_QUEUE_NAME,
  jobQueue,
  redisConnection,
  schedulesQueue,
  webhookQueue,
} from '../queue/bullmq';
import { JobData, WebhookJobData } from '../interfaces/job';
import { jobHandlers } from './handlers';
import { cleanupOldData } from './maintenance';
import { createScheduleTicker } from './schedules';
import { safeFetch } from '../security/webhook-url';
import { createJobHandlers, createWebhookDeliverer } from './processor';
import { logger as rootLogger, throttledErrorLogger } from '../logger';

const SHUTDOWN_TIMEOUT_MS = 30000;

try {
  assertProductionConfig();
} catch (err) {
  rootLogger.fatal({ err }, 'Worker failed to start');
  process.exit(1);
}

const workerId = `${os.hostname()}-${process.pid}`;
const logger = rootLogger.child({ workerId });
let activeJobs = 0;

const { processJob, onCompleted, onFailed } = createJobHandlers({
  pool,
  webhookQueue,
  workerId,
  handlers: jobHandlers,
});
const deliverWebhook = createWebhookDeliverer({
  pool,
  fetch: safeFetch,
  secret: env.webhookSecret,
  maxAttempts: env.webhookMaxAttempts,
});

const blockingConnection = () => new Redis(env.redisUrl, { maxRetriesPerRequest: null });

const worker = new Worker<JobData>(
  DEFAULT_QUEUE_NAME,
  async (job) => {
    activeJobs++;
    try {
      return await processJob(job);
    } finally {
      activeJobs--;
    }
  },
  { connection: blockingConnection(), concurrency: env.workerConcurrency }
);

const webhookWorker = new Worker<WebhookJobData>(WEBHOOK_QUEUE_NAME, deliverWebhook, {
  connection: blockingConnection(),
  concurrency: env.workerConcurrency,
});

worker.on('completed', onCompleted);
worker.on('failed', (job, err) => {
  if (job) void onFailed(job, err);
});
function watchErrors(w: Worker, msg: string): void {
  w.on('error', throttledErrorLogger(logger, msg).error);
}

watchErrors(worker, 'Job worker error');
watchErrors(webhookWorker, 'Webhook worker error');
const scheduleWorker = new Worker(
  SCHEDULES_QUEUE_NAME,
  createScheduleTicker({ pool, queue: jobQueue }),
  {
    connection: blockingConnection(),
    concurrency: 1,
  }
);
watchErrors(scheduleWorker, 'Schedule worker error');
scheduleWorker.on('failed', (job, err) =>
  logger.error({ err, schedule: job?.data.name }, 'Schedule tick failed')
);

const maintenanceQueue = new Queue(MAINTENANCE_QUEUE_NAME, { connection: redisConnection });
const maintenanceWorker = new Worker(
  MAINTENANCE_QUEUE_NAME,
  async () => {
    const result = await cleanupOldData(pool, env.jobRetentionDays);
    logger.info(result, 'Cleanup finished');
    return result;
  },
  { connection: blockingConnection(), concurrency: 1 }
);
watchErrors(maintenanceWorker, 'Maintenance worker error');
maintenanceWorker.on('failed', (_job, err) => logger.error({ err }, 'Cleanup failed'));

maintenanceQueue
  .upsertJobScheduler(
    'cleanup',
    { pattern: env.cleanupCron },
    { name: 'cleanup', opts: { removeOnComplete: 10, removeOnFail: 50 } }
  )
  .catch((err) => logger.error({ err }, 'Could not schedule cleanup'));

webhookWorker.on('failed', (job, err) => {
  logger.warn(
    { err, deliveryId: job?.id, jobId: job?.data.jobId, attempt: job?.attemptsMade },
    'Webhook delivery failed'
  );
});

async function heartbeat(): Promise<void> {
  try {
    await pool.query(
      `INSERT INTO workers (id, queue_name, concurrency, active_jobs, status, last_heartbeat)
       VALUES ($1, $2, $3, $4, 'online', NOW())
       ON CONFLICT (id) DO UPDATE SET last_heartbeat = NOW(), status = 'online', active_jobs = $4`,
      [workerId, DEFAULT_QUEUE_NAME, env.workerConcurrency, activeJobs]
    );
  } catch (err) {
    logger.error({ err }, 'Heartbeat failed');
  }
}

void heartbeat();
const heartbeatInterval = setInterval(heartbeat, env.heartbeatIntervalMs);

let shuttingDown = false;
async function shutdown(signal: string) {
  if (shuttingDown) return;
  shuttingDown = true;
  logger.info({ signal }, 'Draining worker');
  clearInterval(heartbeatInterval);
  setTimeout(() => process.exit(1), SHUTDOWN_TIMEOUT_MS).unref();
  try {
    await Promise.all([
      worker.close(),
      webhookWorker.close(),
      maintenanceWorker.close(),
      scheduleWorker.close(),
    ]);
    await pool.query(`UPDATE workers SET status = 'offline', active_jobs = 0 WHERE id = $1`, [
      workerId,
    ]);
    await Promise.all([
      jobQueue.close(),
      webhookQueue.close(),
      maintenanceQueue.close(),
      schedulesQueue.close(),
    ]);
    await pool.end();
    redisConnection.disconnect();
  } catch (err) {
    logger.error({ err }, 'Shutdown error');
  }
  process.exit(0);
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

logger.info({ concurrency: env.workerConcurrency }, 'Worker started');
