import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'fs';
import os from 'os';
import path from 'path';
import { loadMigrations, runMigrations } from '../src/db/migrate';

function fakeMigrationPool(applied: { name: string; checksum: string }[] = [], failOn?: string) {
  const sqls: string[] = [];
  let released = false;
  const client = {
    query: async (sql: string) => {
      sqls.push(sql.trim());
      if (failOn && sql.includes(failOn)) throw new Error('syntax error');
      if (sql.startsWith('SELECT name, checksum')) return { rows: applied };
      return { rows: [] };
    },
    release: () => {
      released = true;
    },
  };
  return { pool: { connect: async () => client }, sqls, isReleased: () => released };
}

const m = (name: string, sql: string, checksum = `sum-${name}`) => ({ name, sql, checksum });
const quiet = () => undefined;

describe('runMigrations', () => {
  it('applies pending migrations in order inside transactions, under a lock', async () => {
    const { pool, sqls, isReleased } = fakeMigrationPool([
      { name: '001_a.sql', checksum: 'sum-001_a.sql' },
    ]);
    const ran = await runMigrations(
      pool,
      [m('001_a.sql', 'SELECT 1'), m('002_b.sql', 'SELECT 2'), m('003_c.sql', 'SELECT 3')],
      quiet
    );

    assert.deepEqual(ran, ['002_b.sql', '003_c.sql']);
    assert.match(sqls[0], /pg_advisory_lock/);
    const body = sqls.slice(3, -1);
    assert.deepEqual(
      body.map((s) => s.split(' ')[0]),
      ['BEGIN', 'SELECT', 'INSERT', 'COMMIT', 'BEGIN', 'SELECT', 'INSERT', 'COMMIT']
    );
    assert.match(sqls.at(-1)!, /pg_advisory_unlock/);
    assert.ok(isReleased());
  });

  it('refuses to run when an applied migration was edited', async () => {
    const { pool, sqls } = fakeMigrationPool([{ name: '001_a.sql', checksum: 'old' }]);
    await assert.rejects(
      runMigrations(pool, [m('001_a.sql', 'SELECT 1', 'new')], quiet),
      /was changed after it was applied/
    );
    assert.ok(!sqls.includes('BEGIN'));
  });

  it('rolls back a failing migration and still releases the lock', async () => {
    const { pool, sqls, isReleased } = fakeMigrationPool([], 'BROKEN');
    await assert.rejects(
      runMigrations(pool, [m('001_a.sql', 'BROKEN SQL')], quiet),
      /001_a.sql failed/
    );
    assert.ok(sqls.includes('ROLLBACK'));
    assert.ok(!sqls.includes('COMMIT'));
    assert.match(sqls.at(-1)!, /pg_advisory_unlock/);
    assert.ok(isReleased());
  });
});

describe('loadMigrations', () => {
  it('loads only numbered .sql files, sorted, with checksums', () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'mig-'));
    writeFileSync(path.join(dir, '002_b.sql'), 'SELECT 2');
    writeFileSync(path.join(dir, '001_a.sql'), 'SELECT 1');
    writeFileSync(path.join(dir, 'notes.md'), 'ignore me');

    const files = loadMigrations(dir);
    assert.deepEqual(
      files.map((f) => f.name),
      ['001_a.sql', '002_b.sql']
    );
    assert.equal(files[0].checksum.length, 64);
  });

  it('ships the real migrations in order', () => {
    const names = loadMigrations().map((f) => f.name);
    assert.deepEqual(names.slice(0, 2), ['001_initial.sql', '002_job_result.sql']);
  });
});
