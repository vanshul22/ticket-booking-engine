import type { Redis } from '../redis.ts';

// Token bucket, evaluated atomically inside Redis using Redis's own clock.
const TOKEN_BUCKET = `
local capacity = tonumber(ARGV[1])
local per_second = tonumber(ARGV[2])
local time = redis.call('TIME')
local now = time[1] * 1000 + math.floor(time[2] / 1000)

local state = redis.call('HMGET', KEYS[1], 'tokens', 'at')
local tokens = tonumber(state[1]) or capacity
local at = tonumber(state[2]) or now
tokens = math.min(capacity, tokens + (now - at) * per_second / 1000)

local allowed = 0
if tokens >= 1 then
  tokens = tokens - 1
  allowed = 1
end
redis.call('HSET', KEYS[1], 'tokens', tostring(tokens), 'at', now)
redis.call('PEXPIRE', KEYS[1], math.ceil(capacity / per_second * 1000) + 1000)
return allowed
`;

/**
 * Fails OPEN: if Redis is unreachable, requests are let through. The limiter protects
 * capacity, not correctness, so an outage here should not stop ticket sales.
 */
export async function allowRequest(
  redis: Redis,
  key: string,
  burst: number,
  perSecond: number,
): Promise<boolean> {
  try {
    return (await redis.eval(TOKEN_BUCKET, 1, `rate:${key}`, burst, perSecond)) === 1;
  } catch {
    return true;
  }
}
