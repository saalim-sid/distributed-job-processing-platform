import { assertProductionConfig, env } from '../config/env';
import { pool } from '../db/pool';
import { jobQueue, redisConnection, schedulesQueue, webhookQueue } from '../queue/bullmq';
import { logger } from '../logger';
import { buildServer } from './app';

const SHUTDOWN_TIMEOUT_MS = 15000;

const start = async () => {
  assertProductionConfig();

  const fastify = await buildServer(
    { pool, queue: jobQueue, redis: redisConnection, schedulesQueue },
    { loggerInstance: logger, trustProxy: env.trustProxy }
  );

  let shuttingDown = false;
  async function shutdown(signal: string) {
    if (shuttingDown) return;
    shuttingDown = true;
    fastify.log.info(`${signal} received, shutting down API server...`);
    setTimeout(() => process.exit(1), SHUTDOWN_TIMEOUT_MS).unref();
    try {
      await fastify.close();
      await Promise.all([jobQueue.close(), webhookQueue.close(), schedulesQueue.close()]);
      await pool.end();
      redisConnection.disconnect();
    } catch (err) {
      fastify.log.error(err, 'Shutdown error');
    }
    process.exit(0);
  }

  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));

  await fastify.listen({ port: env.port, host: '0.0.0.0' });
};

start().catch((err) => {
  logger.fatal({ err }, 'API failed to start');
  process.exit(1);
});
