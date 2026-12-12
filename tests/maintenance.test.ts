import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { cleanupOldData } from '../src/worker/maintenance';
import { fakePool } from './helpers/fakes';

describe('cleanupOldData', () => {
  it('deletes finished jobs in batches until a short batch, then dead workers', async () => {
    const pool = fakePool([
      { rows: [], rowCount: 2 },
      { rows: [], rowCount: 2 },
      { rows: [], rowCount: 1 },
      { rows: [], rowCount: 3 },
    ]);

    const result = await cleanupOldData(pool as any, 30, 2);

    assert.deepEqual(result, { jobs: 5, workers: 3 });
    assert.equal(pool.calls.length, 4);
    assert.match(pool.calls[0].sql, /status IN \('completed', 'failed', 'cancelled'\)/);
    assert.deepEqual(pool.calls[0].params, [30, 2]);
    assert.match(pool.calls[3].sql, /DELETE FROM workers/);
  });

  it('never deletes queued, active or retrying jobs', async () => {
    const pool = fakePool();
    await cleanupOldData(pool as any, 30);
    assert.doesNotMatch(pool.calls[0].sql, /'queued'|'active'|'retrying'/);
  });
});
