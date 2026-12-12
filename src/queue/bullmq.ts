import { Queue } from 'bullmq';
import Redis from 'ioredis';
import { env } from '../config/env';
import { logger, throttledErrorLogger } from '../logger';

export const DEFAULT_QUEUE_NAME = 'default';
export const WEBHOOK_QUEUE_NAME = 'webhooks';
export const MAINTENANCE_QUEUE_NAME = 'maintenance';
export const SCHEDULES_QUEUE_NAME = 'schedules';

const SEVEN_DAYS_SEC = 7 * 24 * 3600;

export const redisConnection = new Redis(env.redisUrl, {
  maxRetriesPerRequest: 1,
  connectTimeout: 5000,
});

const redisErrors = throttledErrorLogger(logger, 'Redis error');
redisConnection.on('error', redisErrors.error);
redisConnection.on('ready', redisErrors.recovered);

export const jobQueue = new Queue(DEFAULT_QUEUE_NAME, {
  connection: redisConnection,
  defaultJobOptions: {
    attempts: 3,
    backoff: { type: 'exponential', delay: 1000 },
    removeOnComplete: { count: 1000 },
    removeOnFail: { age: SEVEN_DAYS_SEC },
  },
});

export const webhookQueue = new Queue(WEBHOOK_QUEUE_NAME, {
  connection: redisConnection,
  defaultJobOptions: {
    attempts: env.webhookMaxAttempts,
    backoff: { type: 'exponential', delay: 5000 },
    removeOnComplete: { count: 1000 },
    removeOnFail: { age: SEVEN_DAYS_SEC },
  },
});

export const schedulesQueue = new Queue(SCHEDULES_QUEUE_NAME, { connection: redisConnection });
