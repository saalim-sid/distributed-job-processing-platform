import { FastifyReply, FastifyRequest } from 'fastify';
import Redis from 'ioredis';
import { isPublicRoute, tenantId } from '../auth/api-key';
import { env } from '../config/env';

const TOKEN_BUCKET_LUA = `
local key = KEYS[1]
local burst = tonumber(ARGV[1])
local refill_rate = tonumber(ARGV[2])
local now_ms = tonumber(ARGV[3])
local cost = tonumber(ARGV[4])

local data = redis.call('HMGET', key, 'tokens', 'last_refill')
local tokens = tonumber(data[1])
local last_refill = tonumber(data[2])

if tokens == nil then
  tokens = burst
  last_refill = now_ms
else
  local elapsed_sec = math.max(0, (now_ms - last_refill) / 1000)
  tokens = math.min(burst, tokens + (elapsed_sec * refill_rate))
  last_refill = now_ms
end

local allowed = 0
local reset_after_ms = 0

if tokens >= cost then
  tokens = tokens - cost
  allowed = 1
else
  reset_after_ms = math.ceil(((cost - tokens) / refill_rate) * 1000)
end

redis.call('HSET', key, 'tokens', tokens, 'last_refill', last_refill)
redis.call('PEXPIRE', key, math.ceil((burst / refill_rate) * 1000) + 1000)

return { allowed, math.floor(tokens), reset_after_ms }
`;

export function createTokenBucketHook(redis: Pick<Redis, 'eval'>) {
  return async function tokenBucketRateLimit(request: FastifyRequest, reply: FastifyReply) {
    if (isPublicRoute(request)) {
      return;
    }

    const redisKey = `ratelimit:bucket:${tenantId(request)}`;

    const result = (await redis.eval(
      TOKEN_BUCKET_LUA,
      1,
      redisKey,
      env.rateLimitBurst,
      env.rateLimitRefillPerSec,
      Date.now(),
      1
    )) as [number, number, number];

    const [allowed, remaining, resetAfterMs] = result;

    reply.header('X-RateLimit-Limit', env.rateLimitBurst);
    reply.header('X-RateLimit-Remaining', Math.max(0, remaining));
    reply.header('X-RateLimit-Reset', Math.ceil((Date.now() + resetAfterMs) / 1000));

    if (allowed === 0) {
      const retryAfterSec = Math.max(1, Math.ceil(resetAfterMs / 1000));
      reply.header('Retry-After', retryAfterSec);
      return reply.code(429).send({
        error: 'Too Many Requests',
        message: 'Rate limit exceeded. Please retry after the indicated period.',
        retryAfterSeconds: retryAfterSec,
      });
    }
  };
}
