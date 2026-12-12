import { Pool } from 'pg';
import { env } from '../config/env';
import { logger, throttledErrorLogger } from '../logger';

export const pool = new Pool({
  connectionString: env.databaseUrl,
  max: env.dbPoolMax,
  statement_timeout: env.dbStatementTimeoutMs,
  idleTimeoutMillis: 30000,
  connectionTimeoutMillis: 5000,
});

pool.on('error', throttledErrorLogger(logger, 'Idle Postgres client error').error);
