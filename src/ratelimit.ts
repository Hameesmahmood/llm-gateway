// Per-key rate limiting with a token bucket.
//
// The bucket lives in Redis, so every gateway instance shares it, and a Lua script refills, checks and
// takes in one atomic step, on Redis's own clock. The bucket holds 10 seconds' worth of requests, not a
// minute's: a bucket that starts with a full minute's worth lets that burst through on top of the
// steady rate, nearly twice the limit in the first minute (Week 4's lesson).
//
// LocalRateLimiter is the same algorithm in one process's memory. It exists for the switched-off
// experiment: two gateway instances with one each let a key through at twice its limit.
import { LUA_NOW_MS, type Redis, runScript } from "./redis.ts";

export const BURST_SECONDS = 10;

export interface Decision {
  allowed: boolean;
  /** Milliseconds until a token is available; 0 when allowed. */
  retryAfterMs: number;
}

export interface RateLimiter {
  take(keyId: string, rpm: number): Promise<Decision>;
}

function bucketShape(rpm: number): { capacity: number; perMs: number } {
  return { capacity: Math.max(1, (rpm * BURST_SECONDS) / 60), perMs: rpm / 60_000 };
}

// KEYS[1]: the bucket. ARGV: capacity, refill per millisecond, cost.
// The level is stored as a string so its fraction survives; only whole numbers are returned, because
// Redis truncates Lua floats in replies.
const TAKE = `
${LUA_NOW_MS}
local capacity = tonumber(ARGV[1])
local per_ms = tonumber(ARGV[2])
local cost = tonumber(ARGV[3])
local stored = redis.call('HMGET', KEYS[1], 'level', 'ts')
local level = tonumber(stored[1]) or capacity
local ts = tonumber(stored[2]) or now
level = math.min(capacity, level + math.max(0, now - ts) * per_ms)
local allowed, retry = 0, 0
if level >= cost then
  level = level - cost
  allowed = 1
else
  retry = math.ceil((cost - level) / per_ms)
end
redis.call('HSET', KEYS[1], 'level', tostring(level), 'ts', tostring(now))
redis.call('PEXPIRE', KEYS[1], math.ceil(capacity / per_ms) + 1000)
return {allowed, retry}
`;

export class RedisRateLimiter implements RateLimiter {
  private readonly redis: Redis;

  constructor(redis: Redis) {
    this.redis = redis;
  }

  async take(keyId: string, rpm: number): Promise<Decision> {
    const { capacity, perMs } = bucketShape(rpm);
    const [allowed, retry] = (await runScript(this.redis, TAKE, [`ratelimit:${keyId}`], [capacity, perMs, 1])) as number[];
    return { allowed: allowed === 1, retryAfterMs: retry ?? 0 };
  }
}

export class LocalRateLimiter implements RateLimiter {
  private readonly buckets = new Map<string, { level: number; ts: number }>();
  private readonly now: () => number;

  constructor(now: () => number = Date.now) {
    this.now = now;
  }

  async take(keyId: string, rpm: number): Promise<Decision> {
    const { capacity, perMs } = bucketShape(rpm);
    const now = this.now();
    const bucket = this.buckets.get(keyId) ?? { level: capacity, ts: now };
    bucket.level = Math.min(capacity, bucket.level + Math.max(0, now - bucket.ts) * perMs);
    bucket.ts = now;
    this.buckets.set(keyId, bucket);
    if (bucket.level >= 1) {
      bucket.level -= 1;
      return { allowed: true, retryAfterMs: 0 };
    }
    return { allowed: false, retryAfterMs: Math.ceil((1 - bucket.level) / perMs) };
  }
}
