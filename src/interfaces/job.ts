import type { Queue } from 'bullmq';
import type Redis from 'ioredis';
import type { Pool } from 'pg';

export interface JobData {
  jobId: string;
  type: string;
  payload: Record<string, unknown>;
  webhookUrl?: string | null;
}

export interface CreateJobBody {
  type: string;
  payload?: Record<string, unknown>;
  priority?: number;
  maxAttempts?: number;
  delayMs?: number;
  webhookUrl?: string;
}

export interface JobIdParams {
  id: string;
}

export interface ListJobsQuery {
  status?: string;
  limit?: number;
  offset?: number;
}

export interface JobRouteDeps {
  pool: Pick<Pool, 'query'>;
  queue: Pick<Queue, 'add' | 'getJob'>;
  redis: Pick<Redis, 'get' | 'set' | 'del'>;
}

export interface ServerDeps extends JobRouteDeps, ScheduleRouteDeps {
  redis: Pick<Redis, 'get' | 'set' | 'del' | 'ping' | 'eval'>;
}

export type WebhookEvent = 'job.completed' | 'job.failed';

export interface WebhookJobData {
  deliveryId: string;
  jobId: string;
  webhookUrl: string;
  event: WebhookEvent;
  body: string;
}

export interface JobResult {
  processed?: boolean;
  skipped?: boolean;
  reason?: string;
  durationMs?: number;
  result?: unknown;
}

export interface WorkerDeps {
  pool: Pick<Pool, 'query'>;
  webhookQueue: Pick<Queue, 'add'>;
  workerId: string;
  handlers: JobHandlerRegistry;
}

export interface WebhookDeliveryDeps {
  pool: Pick<Pool, 'query'>;
  fetch: typeof fetch;
  secret: string;
  maxAttempts: number;
}

export interface JobHandlerContext {
  jobId: string;
  attempt: number;
  signal: AbortSignal;
}

export type JobHandler = (
  payload: Record<string, unknown>,
  ctx: JobHandlerContext
) => Promise<unknown>;

export interface JobHandlerDefinition {
  handler: JobHandler;
  timeoutMs?: number;
}

export type JobHandlerRegistry = Record<string, JobHandlerDefinition>;

export interface MigrationClient {
  query: (sql: string, params?: unknown[]) => Promise<{ rows: any[] }>;
  release: () => void;
}

export interface MigrationPool {
  connect: () => Promise<MigrationClient>;
}

export interface MigrationFile {
  name: string;
  sql: string;
  checksum: string;
}

export interface CleanupResult {
  jobs: number;
  workers: number;
}

export interface CreateJobInput {
  type: string;
  payload: Record<string, unknown>;
  priority: number;
  maxAttempts: number;
  delayMs: number;
  webhookUrl: string | null;
}

export interface CreatedJob {
  jobId: string;
  status: string;
  createdAt: string;
}

export interface CreateJobDeps {
  pool: Pick<Pool, 'query'>;
  queue: Pick<Queue, 'add'>;
}

export interface ScheduleBody {
  type: string;
  cronExpression: string;
  timezone?: string;
  payload?: Record<string, unknown>;
  priority?: number;
  maxAttempts?: number;
  webhookUrl?: string;
  isActive?: boolean;
}

export interface ScheduleNameParams {
  name: string;
}

export interface ScheduleTickData {
  name: string;
}

export interface ScheduleRouteDeps {
  pool: Pick<Pool, 'query'>;
  schedulesQueue: Pick<Queue, 'upsertJobScheduler' | 'removeJobScheduler'>;
}
