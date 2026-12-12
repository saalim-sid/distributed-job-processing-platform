import dotenv from 'dotenv';
import { readFileSync } from 'fs';

dotenv.config();

const DEFAULT_WEBHOOK_SECRET = 'dev-webhook-secret-change-me';
const DEFAULT_DATABASE_URL = 'postgresql://postgres:postgres@localhost:5432/job_platform';
const DEFAULT_REDIS_URL = 'redis://localhost:6379';

export function readSecret(
  name: string,
  source: NodeJS.ProcessEnv = process.env
): string | undefined {
  const file = source[`${name}_FILE`];
  if (file) {
    if (source[name]) throw new Error(`Set either ${name} or ${name}_FILE, not both`);
    try {
      return readFileSync(file, 'utf8').trim();
    } catch (err) {
      throw new Error(`Cannot read ${name}_FILE at ${file}: ${(err as Error).message}`);
    }
  }
  return source[name] || undefined;
}

function num(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value) || value <= 0) {
    throw new Error(`${name} must be a positive number, got "${raw}"`);
  }
  return value;
}

export const env = {
  nodeEnv: process.env.NODE_ENV || 'development',
  logLevel: process.env.LOG_LEVEL || 'info',
  serviceName: process.env.SERVICE_NAME || 'job-platform',
  port: num('PORT', 3000),
  databaseUrl: readSecret('DATABASE_URL') || DEFAULT_DATABASE_URL,
  dbPoolMax: num('DB_POOL_MAX', 10),
  dbStatementTimeoutMs: num('DB_STATEMENT_TIMEOUT_MS', 30000),
  redisUrl: readSecret('REDIS_URL') || DEFAULT_REDIS_URL,
  workerConcurrency: num('WORKER_CONCURRENCY', 5),
  heartbeatIntervalMs: 10000,
  workerStaleSeconds: 30,
  rateLimitBurst: num('RATE_LIMIT_BURST', 60),
  rateLimitRefillPerSec: num('RATE_LIMIT_REFILL_PER_SEC', 10),
  trustProxy: process.env.TRUST_PROXY === 'true',
  webhookSecret: readSecret('WEBHOOK_SECRET') || DEFAULT_WEBHOOK_SECRET,
  webhookAllowPrivate: process.env.WEBHOOK_ALLOW_PRIVATE === 'true',
  webhookMaxAttempts: num('WEBHOOK_MAX_ATTEMPTS', 5),
  jobRetentionDays: num('JOB_RETENTION_DAYS', 30),
  metricsToken: readSecret('METRICS_TOKEN') || '',
  cleanupCron: process.env.CLEANUP_CRON || '0 3 * * *',
  apiKeys: new Set(
    (readSecret('API_KEYS') || '')
      .split(',')
      .map((k) => k.trim())
      .filter(Boolean)
  ),
};

export function assertProductionConfig(): void {
  if (env.nodeEnv !== 'production') return;
  const problems: string[] = [];
  if (env.databaseUrl === DEFAULT_DATABASE_URL) problems.push('DATABASE_URL must be set');
  if (env.redisUrl === DEFAULT_REDIS_URL) problems.push('REDIS_URL must be set');
  if (env.apiKeys.size === 0) problems.push('API_KEYS must be set');
  if ([...env.apiKeys].some((k) => k.length < 24)) problems.push('each API key needs 24+ chars');
  if (env.webhookSecret === DEFAULT_WEBHOOK_SECRET || env.webhookSecret.length < 32) {
    problems.push('WEBHOOK_SECRET must be a random value of 32+ chars');
  }
  if (env.webhookAllowPrivate) problems.push('WEBHOOK_ALLOW_PRIVATE must be false');
  if (env.metricsToken && env.metricsToken.length < 24) {
    problems.push('METRICS_TOKEN needs 24+ chars');
  }
  if (problems.length) {
    throw new Error(`Unsafe production config: ${problems.join('; ')}`);
  }
}
