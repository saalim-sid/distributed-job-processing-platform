import Fastify, { FastifyServerOptions } from 'fastify';
import swagger from '@fastify/swagger';
import swaggerUi from '@fastify/swagger-ui';
import { apiKeyAuth } from '../auth/api-key';
import { env } from '../config/env';
import { createTokenBucketHook } from '../rate-limit/token-bucket';
import { ServerDeps } from '../interfaces/job';
import { jobRoutes } from './routes/jobs';
import { scheduleRoutes } from './routes/schedules';

export async function buildServer(deps: ServerDeps, opts: FastifyServerOptions = {}) {
  const { pool, redis } = deps;
  const fastify = Fastify(opts);

  const parseJson = fastify.getDefaultJsonParser('error', 'error');
  fastify.removeContentTypeParser('application/json');
  fastify.addContentTypeParser('application/json', { parseAs: 'string' }, (request, body, done) => {
    if (body === '') return done(null, undefined);
    parseJson(request, body as string, done);
  });

  await fastify.register(swagger, {
    openapi: {
      info: {
        title: 'Distributed Job Processing Platform API',
        version: '1.0.0',
      },
      components: {
        securitySchemes: {
          apiKey: { type: 'apiKey', name: 'x-api-key', in: 'header' },
          metricsToken: { type: 'http', scheme: 'bearer' },
        },
      },
      security: [{ apiKey: [] }],
    },
  });

  await fastify.register(swaggerUi, { routePrefix: '/docs' });

  fastify.addHook('onRequest', createTokenBucketHook(redis));
  fastify.addHook('onRequest', apiKeyAuth);

  fastify.addHook('onSend', async (_request, reply) => {
    reply.header('X-Content-Type-Options', 'nosniff');
    reply.header('X-Frame-Options', 'DENY');
  });

  fastify.setErrorHandler((error, request, reply) => {
    const statusCode = (error as { statusCode?: number }).statusCode || 500;
    const message = error instanceof Error ? error.message : 'Request failed';
    if (statusCode >= 500) request.log.error(error);
    else request.log.warn({ err: error }, message);
    reply.code(statusCode).send({
      error: statusCode >= 500 ? 'Internal Server Error' : message,
    });
  });

  fastify.get('/api/v1/health', { schema: { security: [] } }, async (request, reply) => {
    const check = (p: Promise<unknown>) =>
      p.then(
        () => 'connected',
        (err) => {
          request.log.error({ err }, 'Health check dependency failed');
          return 'down';
        }
      );
    const [postgres, redisStatus] = await Promise.all([
      check(pool.query('SELECT 1')),
      check(redis.ping()),
    ]);
    const ok = postgres === 'connected' && redisStatus === 'connected';
    reply.code(ok ? 200 : 503);
    return { status: ok ? 'ok' : 'degraded', postgres, redis: redisStatus };
  });

  fastify.get(
    '/metrics',
    { schema: { security: [{ apiKey: [] }, { metricsToken: [] }] } },
    async (_request, reply) => {
      const { rows: jobCounts } = await pool.query(
        `SELECT status, COUNT(*)::int AS count FROM jobs GROUP BY status`
      );
      const { rows: workerCounts } = await pool.query(
        `SELECT COUNT(*)::int AS count FROM workers
       WHERE status = 'online' AND last_heartbeat >= NOW() - make_interval(secs => $1)`,
        [env.workerStaleSeconds]
      );

      const lines = [
        '# HELP jobs_total Total number of jobs by status',
        '# TYPE jobs_total gauge',
        ...jobCounts.map((r) => `jobs_total{status="${r.status}"} ${r.count}`),
        '# HELP workers_online Number of online background workers',
        '# TYPE workers_online gauge',
        `workers_online ${workerCounts[0]?.count ?? 0}`,
      ];

      reply.header('Content-Type', 'text/plain; version=0.0.4; charset=utf-8');
      return lines.join('\n') + '\n';
    }
  );

  await fastify.register(jobRoutes, deps);
  await fastify.register(scheduleRoutes, deps);

  return fastify;
}
