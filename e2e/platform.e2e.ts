import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { ChildProcess, execSync, spawn, spawnSync } from 'child_process';
import crypto from 'crypto';
import http from 'http';
import { AddressInfo } from 'net';
import os from 'os';
import path from 'path';
import { Pool } from 'pg';

const DATABASE_URL = process.env.E2E_DATABASE_URL;
const REDIS_URL = process.env.E2E_REDIS_URL;
if (!DATABASE_URL || !REDIS_URL) {
  throw new Error(
    'Set E2E_DATABASE_URL and E2E_REDIS_URL. Use a DISPOSABLE database and Redis: this suite changes data.'
  );
}

const ROOT = path.resolve(__dirname, '..');
const RUN = crypto.randomBytes(4).toString('hex');
const PORT = 53000 + Math.floor(Math.random() * 1000);
const BASE = `http://127.0.0.1:${PORT}`;
const API_KEY = `e2e-key-${'a'.repeat(24)}`;
const METRICS_TOKEN = `e2e-metrics-${'b'.repeat(24)}`;
const WEBHOOK_SECRET = `e2e-secret-${'c'.repeat(32)}`;
const REDIS_STOP = process.env.E2E_REDIS_STOP_CMD;
const REDIS_START = process.env.E2E_REDIS_START_CMD;

const childEnv = (extra: Record<string, string> = {}) => ({
  ...process.env,
  NODE_ENV: 'development',
  DATABASE_URL,
  REDIS_URL,
  PORT: String(PORT),
  API_KEYS: API_KEY,
  METRICS_TOKEN,
  WEBHOOK_SECRET,
  WEBHOOK_ALLOW_PRIVATE: 'true',
  CLEANUP_CRON: '* * * * * *',
  LOG_LEVEL: 'info',
  ...extra,
});

interface Proc {
  child: ChildProcess;
  logs: string[];
}

function start(script: string, extra: Record<string, string> = {}): Proc {
  const child = spawn(process.execPath, [script], { cwd: ROOT, env: childEnv(extra) });
  const logs: string[] = [];
  child.stdout!.on('data', (d) => logs.push(...String(d).split('\n').filter(Boolean)));
  child.stderr!.on('data', (d) => logs.push(...String(d).split('\n').filter(Boolean)));
  return { child, logs };
}

function stop(p: Proc, timeoutMs = 15000): Promise<number | null> {
  if (p.child.exitCode !== null) return Promise.resolve(p.child.exitCode);
  return new Promise((resolve) => {
    const timer = setTimeout(() => p.child.kill('SIGKILL'), timeoutMs);
    p.child.once('exit', (code) => {
      clearTimeout(timer);
      resolve(code);
    });
    p.child.kill('SIGTERM');
  });
}

async function waitFor<T>(fn: () => Promise<T | undefined | false>, timeoutMs = 10000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let last: unknown;
  while (Date.now() < deadline) {
    try {
      const value = await fn();
      if (value) return value;
    } catch (err) {
      last = err;
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`Timed out after ${timeoutMs}ms${last ? `: ${(last as Error).message}` : ''}`);
}

const api = (urlPath: string, init: RequestInit = {}) =>
  fetch(`${BASE}${urlPath}`, {
    ...init,
    headers: { 'x-api-key': API_KEY, 'content-type': 'application/json', ...init.headers },
  });

const postJob = (body: object, headers: Record<string, string> = {}) =>
  api('/api/v1/jobs', { method: 'POST', body: JSON.stringify(body), headers });

const errorLines = (p: Proc, from = 0, to = Infinity) =>
  p.logs.filter((line) => {
    try {
      const j = JSON.parse(line);
      return j.level >= 50 && j.time >= from && j.time <= to;
    } catch {
      return false;
    }
  });

describe('platform end-to-end', { timeout: 180000 }, () => {
  const db = new Pool({ connectionString: DATABASE_URL, max: 2 });
  const q = async (sql: string, params: unknown[] = []) => (await db.query(sql, params)).rows;
  const hooks: { sigOk: boolean; event: string; id: string }[] = [];
  let receiver: http.Server;
  let hookUrl = '';
  let apiProc: Proc;
  let workerProc: Proc;
  let jobId = '';
  let delayedId = '';

  before(async () => {
    receiver = http.createServer((req, res) => {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        const expected =
          'sha256=' + crypto.createHmac('sha256', WEBHOOK_SECRET).update(body).digest('hex');
        hooks.push({
          sigOk: req.headers['x-webhook-signature'] === expected,
          event: JSON.parse(body).event,
          id: String(req.headers['x-webhook-id']),
        });
        res.end('ok');
      });
    });
    await new Promise<void>((r) => receiver.listen(0, '127.0.0.1', r));
    hookUrl = `http://127.0.0.1:${(receiver.address() as AddressInfo).port}/hook`;
  });

  after(async () => {
    if (apiProc) await stop(apiProc);
    if (workerProc) await stop(workerProc);
    receiver?.close();
    await db.end();
  });

  it('applies migrations, and a second run is a no-op', () => {
    const first = spawnSync(process.execPath, ['dist/db/migrate.js'], {
      cwd: ROOT,
      env: childEnv(),
    });
    assert.equal(first.status, 0, String(first.stdout) + String(first.stderr));
    const second = spawnSync(process.execPath, ['dist/db/migrate.js'], {
      cwd: ROOT,
      env: childEnv(),
    });
    assert.equal(second.status, 0);
    assert.match(String(second.stdout), /Database is up to date/);
  });

  it('starts the API and worker', async () => {
    apiProc = start('dist/api/server.js');
    workerProc = start('dist/worker/worker.js');
    await waitFor(async () => (await fetch(`${BASE}/api/v1/health`)).status === 200);
    const workerId = `${os.hostname()}-${workerProc.child.pid}`;
    await waitFor(async () => (await q('SELECT status FROM workers WHERE id = $1', [workerId]))[0]);
  });

  it('serves Swagger and enforces auth and validation', async () => {
    assert.equal((await fetch(`${BASE}/docs/`)).status, 200);
    assert.equal((await fetch(`${BASE}/api/v1/workers`)).status, 401);
    assert.equal((await postJob({ type: 'no.such.type' })).status, 400);
  });

  it('runs a job, saves the result, and delivers a signed webhook', async () => {
    const res = await postJob({ type: 'demo.echo', payload: { run: RUN }, webhookUrl: hookUrl });
    assert.equal(res.status, 201);
    jobId = (await res.json()).jobId;

    const body = await waitFor(async () => {
      const r = await (await api(`/api/v1/jobs/${jobId}`)).json();
      return r.job.status === 'completed' && r;
    });
    assert.deepEqual(body.job.result, { echo: { run: RUN } });
    assert.equal(body.attempts[0].attempt_number, 1);

    const hook = await waitFor(async () => hooks.find((h) => h.event === 'job.completed'));
    assert.equal(hook.sigOk, true);
    const [delivery] = await waitFor(async () => {
      const rows = await q('SELECT status FROM webhook_deliveries WHERE id = $1', [hook.id]);
      return rows[0]?.status === 'delivered' && rows;
    });
    assert.equal(delivery.status, 'delivered');
  });

  it('honours Idempotency-Key', async () => {
    const key = `e2e-${RUN}`;
    const a = await postJob({ type: 'demo.echo' }, { 'idempotency-key': key });
    const b = await postJob({ type: 'demo.echo' }, { 'idempotency-key': key });
    assert.equal(a.status, 201);
    assert.equal(b.status, 200);
    assert.deepEqual(await a.json(), await b.json());
  });

  it('cancels a delayed job so it never runs', async () => {
    delayedId = (await (await postJob({ type: 'demo.echo', delayMs: 3000 })).json()).jobId;
    assert.equal((await api(`/api/v1/jobs/${delayedId}/cancel`, { method: 'POST' })).status, 200);
    await new Promise((r) => setTimeout(r, 4000));
    assert.equal(
      (await q('SELECT status FROM jobs WHERE id = $1', [delayedId]))[0].status,
      'cancelled'
    );
  });

  it('retries a failed job', async () => {
    await q(`UPDATE jobs SET status = 'failed' WHERE id = $1`, [jobId]);
    assert.equal((await api(`/api/v1/jobs/${jobId}/retry`, { method: 'POST' })).status, 200);
    await waitFor(
      async () =>
        (await q('SELECT status FROM jobs WHERE id = $1', [jobId]))[0].status === 'completed'
    );
  });

  it('runs a cron schedule, records the run, and stops after delete', async () => {
    const name = `e2e-${RUN}`;
    const put = await api(`/api/v1/schedules/${name}`, {
      method: 'PUT',
      body: JSON.stringify({ type: 'demo.echo', cronExpression: '* * * * * *' }),
    });
    assert.equal(put.status, 200);

    const [row] = await waitFor(async () => {
      const rows = await q('SELECT last_job_id, next_run_at FROM scheduled_jobs WHERE name = $1', [
        name,
      ]);
      return rows[0]?.last_job_id && rows;
    });
    assert.ok(new Date(row.next_run_at) > new Date(Date.now() - 2000));

    const bad = await api(`/api/v1/schedules/${name}-bad`, {
      method: 'PUT',
      body: JSON.stringify({ type: 'demo.echo', cronExpression: 'nope' }),
    });
    assert.equal(bad.status, 400);

    assert.equal((await api(`/api/v1/schedules/${name}`, { method: 'DELETE' })).status, 204);
    await new Promise((r) => setTimeout(r, 1500));
    const count = async () => (await q('SELECT count(*)::int AS n FROM jobs'))[0].n;
    const before = await count();
    await new Promise((r) => setTimeout(r, 2500));
    assert.equal(await count(), before);
  });

  it('cleans up old finished jobs and keeps recent ones', async () => {
    await q(`UPDATE jobs SET updated_at = NOW() - INTERVAL '40 days' WHERE id = $1`, [delayedId]);
    await waitFor(
      async () => (await q('SELECT 1 FROM jobs WHERE id = $1', [delayedId])).length === 0
    );
    assert.equal((await q('SELECT 1 FROM jobs WHERE id = $1', [jobId])).length, 1);
  });

  it('serves metrics with the bearer token', async () => {
    const res = await fetch(`${BASE}/metrics`, {
      headers: { authorization: `Bearer ${METRICS_TOKEN}` },
    });
    assert.equal(res.status, 200);
    assert.match(await res.text(), /workers_online 1/);
  });

  it('rate limits after the burst', async () => {
    const codes = await Promise.all(
      Array.from({ length: 80 }, async () => (await api('/api/v1/workers')).status)
    );
    assert.ok(codes.includes(429), `no 429 in ${codes.length} requests`);
  });

  it(
    'survives a Redis outage without flooding the logs',
    { skip: !REDIS_STOP || !REDIS_START },
    async (t) => {
      await new Promise((r) => setTimeout(r, 3000));
      const outageStart = Date.now();
      execSync(REDIS_STOP!, { stdio: 'ignore' });

      const t0 = Date.now();
      const health = await waitFor(async () => {
        const r = await fetch(`${BASE}/api/v1/health`, { signal: AbortSignal.timeout(5000) });
        return r.status === 503 && r;
      });
      assert.ok(Date.now() - t0 < 5000, 'health did not fail fast');
      assert.equal((await health.json()).redis, 'down');

      await new Promise((r) => setTimeout(r, 5000));
      execSync(REDIS_START!, { stdio: 'ignore' });
      await waitFor(async () => (await fetch(`${BASE}/api/v1/health`)).status === 200, 30000);
      const outageEnd = Date.now();

      const id = (await (await postJob({ type: 'demo.echo' })).json()).jobId;
      await waitFor(
        async () =>
          (await q('SELECT status FROM jobs WHERE id = $1', [id]))[0]?.status === 'completed',
        20000
      );

      const workerErrors = errorLines(workerProc, outageStart, outageEnd).length;
      const apiErrors = errorLines(apiProc, outageStart, outageEnd).length;
      t.diagnostic(
        `outage ${outageEnd - outageStart}ms: worker ${workerErrors} error lines, api ${apiErrors}`
      );
      assert.ok(workerErrors <= 12, `worker logged ${workerErrors} errors during the outage`);
      assert.ok(apiErrors <= 6, `api logged ${apiErrors} errors during the outage`);
      assert.ok(apiProc.logs.some((l) => l.includes('Redis error: recovered')));
    }
  );

  it('shuts down gracefully and marks the worker offline', async () => {
    const workerId = `${os.hostname()}-${workerProc.child.pid}`;
    assert.equal(await stop(workerProc), 0);
    assert.equal(
      (await q('SELECT status FROM workers WHERE id = $1', [workerId]))[0].status,
      'offline'
    );
    assert.equal(await stop(apiProc), 0);
  });

  it('logged no errors apart from the planned outage', () => {
    const unexpected = [...errorLines(apiProc), ...errorLines(workerProc)].filter(
      (l) => !/ECONNREFUSED|max retries per request|Connection is closed/.test(l)
    );
    assert.deepEqual(unexpected, []);
  });

  it('boots in production mode with a safe config', async () => {
    const prod = start('dist/api/server.js', {
      NODE_ENV: 'production',
      WEBHOOK_ALLOW_PRIVATE: 'false',
    });
    try {
      await waitFor(async () => (await fetch(`${BASE}/api/v1/health`)).status === 200);
      assert.ok(prod.logs.some((l) => l.includes('"service":"job-platform"')));
    } finally {
      assert.equal(await stop(prod), 0);
    }
  });
});
