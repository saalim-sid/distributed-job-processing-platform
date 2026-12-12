import { createHash, timingSafeEqual } from 'crypto';
import { FastifyReply, FastifyRequest } from 'fastify';
import { env } from '../config/env';

const PUBLIC_ROUTES = new Set(['/api/v1/health']);

const sha256 = (value: string) => createHash('sha256').update(value).digest();

export function hasValidMetricsToken(request: FastifyRequest): boolean {
  const header = request.headers.authorization;
  if (!env.metricsToken || !header?.startsWith('Bearer ')) return false;
  return timingSafeEqual(sha256(header.slice(7)), sha256(env.metricsToken));
}

export function isPublicRoute(request: FastifyRequest): boolean {
  const route = request.routeOptions.url ?? '';
  if (route === '/metrics') return hasValidMetricsToken(request);
  return PUBLIC_ROUTES.has(route) || route === '/docs' || route.startsWith('/docs/');
}

export function getValidApiKey(request: FastifyRequest): string | null {
  const key = request.headers['x-api-key'];
  return typeof key === 'string' && env.apiKeys.has(key) ? key : null;
}

export function tenantId(request: FastifyRequest): string {
  const key = getValidApiKey(request);
  if (key) return `key:${sha256(key).toString('hex').slice(0, 16)}`;
  return `ip:${request.ip || 'anonymous'}`;
}

export async function apiKeyAuth(request: FastifyRequest, reply: FastifyReply) {
  if (env.apiKeys.size === 0 || isPublicRoute(request)) return;
  if (!getValidApiKey(request)) {
    return reply.code(401).send({ error: 'Unauthorized', message: 'Missing or invalid x-api-key' });
  }
}
