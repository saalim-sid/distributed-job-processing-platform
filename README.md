# Distributed Job Processing Platform

A backend service for accepting, prioritizing, scheduling, and asynchronously processing background jobs using **Node.js**, **TypeScript**, **Fastify**, **PostgreSQL**, **Redis**, and **BullMQ**.

## Quick Start (local development)

```bash
cp .env.example .env
npm install
docker compose up -d
npm run db:migrate
npm run dev:api
npm run dev:worker
```

## Database migrations

Migrations live in `src/db/migrations` as numbered SQL files (`001_initial.sql`, `002_...sql`). `npm run db:migrate` (or `npm run start:migrate` in production) applies the ones not yet run.

- Each file runs inside a transaction and is recorded in `schema_migrations`.
- A Postgres advisory lock stops two containers from migrating at the same time.
- Never edit a file that has already run. The runner refuses to start if its checksum changed. Add a new file instead.
- `CREATE INDEX CONCURRENTLY` cannot run inside a transaction. Use a plain `CREATE INDEX` or run that one by hand.

## Run everything in Docker

```bash
cp .env.example .env
docker compose --profile app up -d --build
```

This starts Postgres, Redis, a one-off `migrate` container, the `api`, and the `worker`. The API waits for the migration to finish.

## Scripts

| Script                  | What it does                                       |
| ----------------------- | -------------------------------------------------- |
| `npm test`              | Unit tests (no Postgres/Redis needed)              |
| `npm run test:e2e`      | End-to-end tests against a real Postgres and Redis |
| `npm run load-test`     | Load test against a running API                    |
| `npm run typecheck`     | Type-checks `src` and `tests`                      |
| `npm run format`        | Formats code with Prettier                         |
| `npm run build`         | Compiles to `dist/`                                |
| `npm run start:api`     | Runs the compiled API                              |
| `npm run start:worker`  | Runs the compiled worker                           |
| `npm run start:migrate` | Applies pending migrations                         |

## Testing

### Unit tests

`npm test` runs everything in `tests/` with fakes. No Postgres or Redis needed, finishes in about a second.

### End-to-end tests

`npm run test:e2e` builds the app, then starts the real API and worker against a real Postgres and Redis and checks every flow over HTTP: migrations, jobs, signed webhooks, idempotency, cancel, retry, cron schedules, cleanup, metrics, rate limiting, a Redis outage, graceful shutdown and production boot.

Use a **disposable** database and Redis. The suite changes data.

```bash
export E2E_DATABASE_URL=postgresql://postgres:postgres@localhost:5432/jobs_e2e
export E2E_REDIS_URL=redis://localhost:6379
# optional, enables the Redis outage test
export E2E_REDIS_STOP_CMD="docker stop job_platform_redis"
export E2E_REDIS_START_CMD="docker start job_platform_redis"
npm run test:e2e
```

CI runs this on every push with throwaway Postgres 16 and Redis 7 containers.

### Load test

Start the API and at least one worker, then:

```bash
RATE_LIMIT_BURST=1000000 RATE_LIMIT_REFILL_PER_SEC=1000000   # set on the API for the test
LOAD_URL=http://localhost:3000 LOAD_API_KEY=<key> LOAD_JOBS=20000 LOAD_CONCURRENCY=100 npm run load-test
```

| Variable           | Default                 |
| ------------------ | ----------------------- |
| `LOAD_URL`         | `http://127.0.0.1:3000` |
| `LOAD_API_KEY`     | empty                   |
| `LOAD_JOBS`        | `2000`                  |
| `LOAD_CONCURRENCY` | `50`                    |
| `LOAD_JOB_TYPE`    | `demo.echo`             |
| `LOAD_TIMEOUT_MS`  | `300000`                |

Baseline measured on 2026-12-12 (Apple M3 Pro, Postgres 17 and Redis 7 on the same machine, one API process, `demo.echo` which does no real work):

| Scenario                                           | Result                                                        |
| -------------------------------------------------- | ------------------------------------------------------------- |
| Submit, 20,000 jobs, 100 clients                   | about 9,500 to 10,800 req/s, p50 8.6 ms, p95 18 ms, p99 43 ms |
| End-to-end, 20,000 jobs, 1 worker, concurrency 5   | about 5,100 jobs/s, all completed, no errors                  |
| Drain 10,000 queued jobs, 1 worker, concurrency 5  | about 6,400 jobs/s                                            |
| Drain 10,000 queued jobs, 1 worker, concurrency 50 | about 10,800 jobs/s                                           |

These numbers show the platform's own overhead. Real handlers (email, HTTP calls, file work) will be much slower, so measure again with your own job types, and over a real network to Postgres and Redis.

## Configuration

| Variable                    | Default                  | Notes                                                                    |
| --------------------------- | ------------------------ | ------------------------------------------------------------------------ |
| `NODE_ENV`                  | `development`            | `production` turns on the startup safety checks below                    |
| `LOG_LEVEL`                 | `info`                   | `debug`, `info`, `warn`, `error`, `silent`                               |
| `SERVICE_NAME`              | `job-platform`           | Added to every log line                                                  |
| `PORT`                      | `3000`                   |                                                                          |
| `DATABASE_URL`              | local Postgres           | Add `?sslmode=require` for managed databases                             |
| `DB_POOL_MAX`               | `10`                     | Max Postgres connections per process                                     |
| `DB_STATEMENT_TIMEOUT_MS`   | `30000`                  | Kills runaway queries                                                    |
| `REDIS_URL`                 | `redis://localhost:6379` | Use `rediss://` for TLS                                                  |
| `WORKER_CONCURRENCY`        | `5`                      | Jobs (and webhooks) processed in parallel per worker                     |
| `RATE_LIMIT_BURST`          | `60`                     | Token bucket size                                                        |
| `RATE_LIMIT_REFILL_PER_SEC` | `10`                     | Tokens added per second                                                  |
| `TRUST_PROXY`               | `false`                  | Set `true` behind a load balancer, so rate limits use the real client IP |
| `API_KEYS`                  | empty                    | Comma-separated. Empty disables auth (development only)                  |
| `WEBHOOK_SECRET`            | dev value                | HMAC key for webhook signatures                                          |
| `WEBHOOK_ALLOW_PRIVATE`     | `false`                  | `true` only for local webhook testing                                    |
| `WEBHOOK_MAX_ATTEMPTS`      | `5`                      | Delivery attempts before a webhook is marked failed                      |
| `METRICS_TOKEN`             | empty                    | Bearer token for Prometheus on `/metrics`                                |
| `JOB_RETENTION_DAYS`        | `30`                     | Finished jobs older than this are deleted                                |
| `CLEANUP_CRON`              | `0 3 * * *`              | When the cleanup runs (UTC)                                              |

With `NODE_ENV=production`, the API and worker refuse to start unless:

- `DATABASE_URL` and `REDIS_URL` are set
- `API_KEYS` is set and every key is at least 24 characters
- `METRICS_TOKEN`, if set, is at least 24 characters
- `WEBHOOK_SECRET` is not the default and is at least 32 characters
- `WEBHOOK_ALLOW_PRIVATE` is `false`

Generate secrets with `openssl rand -hex 32`.

### Secrets from files

`DATABASE_URL`, `REDIS_URL`, `API_KEYS`, `WEBHOOK_SECRET` and `METRICS_TOKEN` can also be read from a file. Set `<NAME>_FILE` to the path instead of `<NAME>`, for example `WEBHOOK_SECRET_FILE=/run/secrets/webhook_secret`. This works with Docker secrets, Kubernetes secret volumes, and Vault Agent. Setting both `<NAME>` and `<NAME>_FILE` is an error.

## Logging

Both processes write JSON logs (pino) to stdout, with `service`, `pid`, and context such as `jobId` and `workerId`. API keys, `Authorization` headers, passwords and secrets are replaced with `[redacted]`.

## Job types

Each job `type` maps to a handler in `src/worker/handlers`. The API only accepts registered types, and Swagger lists them.

To add one:

1. Create `src/worker/handlers/<name>.ts` exporting `{ handler, timeoutMs }`.
2. Register it in `src/worker/handlers/index.ts`.

A handler gets `(payload, { jobId, attempt, signal })`. Throw to retry, throw `UnrecoverableError` from `bullmq` to fail at once. Pass `signal` to `fetch` and similar calls so a timeout really stops the work. The return value is saved in `jobs.result` and sent in the `job.completed` webhook.

`demo.echo` is a sample handler that returns its payload.

## Data retention

A daily cleanup job deletes `completed`, `failed` and `cancelled` jobs older than `JOB_RETENTION_DAYS`, in batches of 1000, along with their attempts and webhook deliveries. Workers with no heartbeat for a day are removed too. Running jobs are never touched.

## API Docs (Swagger)

Open `http://localhost:3000/docs` for the Swagger UI. The raw OpenAPI spec is at `/docs/json`. Use the **Authorize** button to set your `x-api-key`.

## Authentication

Every endpoint except `/api/v1/health` and `/docs` requires a valid `x-api-key` header when `API_KEYS` is set, otherwise it returns `401`.

## Rate Limiting (Token Bucket)

All endpoints except `/api/v1/health` and `/docs` are rate limited per caller. A caller is a valid API key, or the client IP when no valid key is sent. Keys are hashed before they are used in Redis.

Response headers:

- `X-RateLimit-Limit`: bucket burst capacity
- `X-RateLimit-Remaining`: remaining tokens
- `X-RateLimit-Reset`: Unix timestamp (seconds) when the next token is available
- `Retry-After`: seconds to wait (sent with `429 Too Many Requests`)

## Idempotency

Send an `Idempotency-Key` header (max 255 chars) with `POST /api/v1/jobs` to make retries safe.

| Situation                             | Response                         |
| ------------------------------------- | -------------------------------- |
| First request with a key              | `201`, job created               |
| Same key again (within 24 hours)      | `200`, the original response     |
| Same key while the first is in flight | `409`, retry shortly             |
| First request failed                  | The key is released, retry works |

Keys are scoped per caller, so two API keys can use the same `Idempotency-Key` without clashing.

## Webhooks

`webhookUrl` must be `http` or `https` and must not point to a private, loopback, link-local, or reserved address. This is checked when the job is submitted and again before each delivery.

The address is checked again at the moment each connection opens, so a host that changes its DNS to a private IP after the first check is still blocked.

Deliveries run on their own `webhooks` queue with exponential backoff, up to `WEBHOOK_MAX_ATTEMPTS` tries. Every try is tracked in the `webhook_deliveries` table.

Each request carries:

- `X-Webhook-Id`: unique per delivery and the same across retries. Use it to drop duplicates.
- `X-Webhook-Signature`: `sha256=<hex HMAC of the raw body using WEBHOOK_SECRET>`. The body includes a `timestamp`, so receivers can reject old replays.

## Metrics

`GET /metrics` returns Prometheus text: `jobs_total{status=...}` and `workers_online` (workers with a heartbeat in the last 30 seconds).

Set `METRICS_TOKEN` and point Prometheus at it:

```yaml
scrape_configs:
  - job_name: job-platform
    authorization:
      credentials_file: /etc/prometheus/job_platform_token
    static_configs:
      - targets: ['api:3000']
```

The token only opens `/metrics`. Without `METRICS_TOKEN`, `/metrics` needs an API key like other endpoints.

## API Endpoints

### Health

- **`GET /api/v1/health`**  
  Checks PostgreSQL and Redis. Returns `200` when both are up, `503` otherwise.
  ```json
  { "status": "ok", "postgres": "connected", "redis": "connected" }
  ```

### Jobs

- **`POST /api/v1/jobs`**  
  Submit a new immediate or delayed job.

  ```json
  {
    "type": "demo.echo",
    "payload": { "to": "user@example.com" },
    "priority": 10,
    "maxAttempts": 3,
    "delayMs": 0,
    "webhookUrl": "https://example.com/webhooks/jobs"
  }
  ```

  `priority`: `0` to `2097152`, lower runs first. `maxAttempts`: `1` to `50`.

  **Response (`201`):**

  ```json
  { "jobId": "uuid", "status": "queued", "createdAt": "2026-12-12T12:00:00.000Z" }
  ```

- **`GET /api/v1/jobs/:id`**  
  Job details, current status, and attempt history.

- **`GET /api/v1/jobs?status=failed&limit=50&offset=0`**  
  List jobs with optional `status` filter (`queued`, `active`, `retrying`, `completed`, `failed`, `cancelled`) and pagination (`limit` max `100`).

- **`POST /api/v1/jobs/:id/cancel`**  
  Cancel a `queued` or `retrying` job. A job already picked up by a worker is skipped.

- **`POST /api/v1/jobs/:id/retry`**  
  Replay a `failed` job back into the queue.

### Schedules

- **`PUT /api/v1/schedules/:name`**  
  Create or update a cron schedule. Each tick creates a normal job.

  ```json
  {
    "type": "demo.echo",
    "cronExpression": "0 9 * * 1-5",
    "timezone": "Asia/Kolkata",
    "payload": {},
    "priority": 10,
    "maxAttempts": 3,
    "isActive": true
  }
  ```

  `isActive: false` pauses the schedule. Invalid cron expressions or timezones return `400`.

- **`GET /api/v1/schedules`**  
  List schedules with `last_run_at`, `next_run_at`, `last_job_id` (the job the last tick created) and `last_error` (why the last tick failed, cleared on the next success).

- **`DELETE /api/v1/schedules/:name`**  
  Remove a schedule.

### Workers

- **`GET /api/v1/workers`**  
  Registered workers with concurrency, active jobs, status, and last heartbeat. A worker with no heartbeat for 30 seconds is reported as `offline`.
