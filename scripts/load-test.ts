const BASE = process.env.LOAD_URL || 'http://127.0.0.1:3000';
const API_KEY = process.env.LOAD_API_KEY || '';
const JOBS = Number(process.env.LOAD_JOBS || 2000);
const CONCURRENCY = Number(process.env.LOAD_CONCURRENCY || 50);
const TIMEOUT_MS = Number(process.env.LOAD_TIMEOUT_MS || 300000);
const JOB_TYPE = process.env.LOAD_JOB_TYPE || 'demo.echo';

const headers = { 'x-api-key': API_KEY, 'content-type': 'application/json' };

async function completedCount(): Promise<number> {
  const res = await fetch(`${BASE}/metrics`, { headers });
  if (!res.ok) throw new Error(`/metrics returned ${res.status}`);
  const match = (await res.text()).match(/jobs_total\{status="completed"\} (\d+)/);
  return match ? Number(match[1]) : 0;
}

const percentile = (sorted: number[], p: number) =>
  sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))] : 0;

async function main() {
  const baseline = await completedCount();
  const latencies: number[] = [];
  const codes = new Map<number, number>();
  let next = 0;

  const startedAt = performance.now();
  await Promise.all(
    Array.from({ length: CONCURRENCY }, async () => {
      while (next < JOBS) {
        const i = next++;
        const t0 = performance.now();
        const res = await fetch(`${BASE}/api/v1/jobs`, {
          method: 'POST',
          headers,
          body: JSON.stringify({ type: JOB_TYPE, payload: { i } }),
        });
        await res.arrayBuffer();
        latencies.push(performance.now() - t0);
        codes.set(res.status, (codes.get(res.status) ?? 0) + 1);
      }
    })
  );
  const submitMs = performance.now() - startedAt;
  const accepted = codes.get(201) ?? 0;

  let done = 0;
  while (done < accepted && performance.now() - startedAt < TIMEOUT_MS) {
    done = (await completedCount()) - baseline;
    if (done < accepted) await new Promise((r) => setTimeout(r, 250));
  }
  const totalMs = performance.now() - startedAt;

  latencies.sort((a, b) => a - b);
  const ms = (n: number) => `${n.toFixed(1)} ms`;
  const rows: [string, string][] = [
    ['Jobs submitted', String(JOBS)],
    ['Concurrency', String(CONCURRENCY)],
    ['Status codes', [...codes].map(([c, n]) => `${c} x${n}`).join(', ')],
    ['Submit throughput', `${((JOBS / submitMs) * 1000).toFixed(0)} req/s`],
    ['Submit latency p50', ms(percentile(latencies, 50))],
    ['Submit latency p95', ms(percentile(latencies, 95))],
    ['Submit latency p99', ms(percentile(latencies, 99))],
    ['Jobs completed', `${done} / ${accepted}`],
    ['End-to-end throughput', `${((done / totalMs) * 1000).toFixed(0)} jobs/s`],
    ['Total time', `${(totalMs / 1000).toFixed(1)} s`],
  ];
  for (const [k, v] of rows) console.log(`${k.padEnd(24)} ${v}`);

  if (codes.has(429)) {
    console.log(
      '\nSome requests were rate limited. Raise RATE_LIMIT_BURST / RATE_LIMIT_REFILL_PER_SEC for load tests.'
    );
  }
  if (done < accepted) {
    console.log(`\nTimed out: ${accepted - done} jobs still unfinished after ${TIMEOUT_MS} ms.`);
    process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
