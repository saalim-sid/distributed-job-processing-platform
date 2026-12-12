import { createHash } from 'crypto';
import { readdirSync, readFileSync } from 'fs';
import path from 'path';
import { MigrationFile, MigrationPool } from '../interfaces/job';
import { logger } from '../logger';

const MIGRATIONS_DIR = path.join(process.cwd(), 'src/db/migrations');
const LOCK_ID = 727274;

export function loadMigrations(dir: string = MIGRATIONS_DIR): MigrationFile[] {
  return readdirSync(dir)
    .filter((f) => /^\d+_.+\.sql$/.test(f))
    .sort()
    .map((name) => {
      const sql = readFileSync(path.join(dir, name), 'utf8');
      return { name, sql, checksum: createHash('sha256').update(sql).digest('hex') };
    });
}

export async function runMigrations(
  pool: MigrationPool,
  migrations: MigrationFile[],
  log: (msg: string) => void = (msg) => logger.info(msg)
): Promise<string[]> {
  const client = await pool.connect();
  try {
    await client.query('SELECT pg_advisory_lock($1)', [LOCK_ID]);
    await client.query(`CREATE TABLE IF NOT EXISTS schema_migrations (
      name TEXT PRIMARY KEY,
      checksum TEXT NOT NULL,
      applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )`);

    const { rows } = await client.query('SELECT name, checksum FROM schema_migrations');
    const applied = new Map<string, string>(rows.map((r) => [r.name, r.checksum]));

    for (const m of migrations) {
      const known = applied.get(m.name);
      if (known && known !== m.checksum) {
        throw new Error(`Migration ${m.name} was changed after it was applied. Add a new file.`);
      }
    }

    const ran: string[] = [];
    for (const m of migrations.filter((m) => !applied.has(m.name))) {
      await client.query('BEGIN');
      try {
        await client.query(m.sql);
        await client.query('INSERT INTO schema_migrations (name, checksum) VALUES ($1, $2)', [
          m.name,
          m.checksum,
        ]);
        await client.query('COMMIT');
      } catch (err) {
        await client.query('ROLLBACK');
        throw new Error(`Migration ${m.name} failed: ${(err as Error).message}`);
      }
      log(`Applied ${m.name}`);
      ran.push(m.name);
    }
    if (ran.length === 0) log('Database is up to date');
    return ran;
  } finally {
    await client.query('SELECT pg_advisory_unlock($1)', [LOCK_ID]).catch(() => undefined);
    client.release();
  }
}

if (require.main === module) {
  import('./pool').then(async ({ pool }) => {
    try {
      await runMigrations(pool, loadMigrations());
    } catch (err) {
      logger.error({ err }, 'Migration failed');
      process.exitCode = 1;
    } finally {
      await pool.end();
    }
  });
}
