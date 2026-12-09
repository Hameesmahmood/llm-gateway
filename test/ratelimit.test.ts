import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { LocalRateLimiter, RedisRateLimiter } from "../src/ratelimit.ts";
import { startRedis } from "./redis.ts";

let env: Awaited<ReturnType<typeof startRedis>>;
beforeAll(async () => {
  env = await startRedis();
});
afterAll(async () => env?.stop());

async function allowedOutOf(take: () => Promise<{ allowed: boolean }>, attempts: number): Promise<number> {
  let allowed = 0;
  for (let i = 0; i < attempts; i++) if ((await take()).allowed) allowed++;
  return allowed;
}

describe("token bucket in Redis", () => {
  it("allows a burst of 10 seconds' worth, then refuses with a wait", async () => {
    const limiter = new RedisRateLimiter(await env.connect());
    // 60 a minute: a bucket of 10.
    expect(await allowedOutOf(() => limiter.take("k-burst", 60), 15)).toBe(10);
    const refused = await limiter.take("k-burst", 60);
    expect(refused.allowed).toBe(false);
    expect(refused.retryAfterMs).toBeGreaterThan(0);
    expect(refused.retryAfterMs).toBeLessThanOrEqual(1000);
  });

  it("is shared: two instances (two connections) together get one key's limit", async () => {
    const a = new RedisRateLimiter(await env.connect());
    const b = new RedisRateLimiter(await env.connect());
    const results = await Promise.all(Array.from({ length: 30 }, (_, i) => (i % 2 ? a : b).take("k-shared", 60)));
    expect(results.filter((r) => r.allowed)).toHaveLength(10);
  });
});

describe("switched off: a bucket in each instance's memory", () => {
  it("lets two instances through at twice the limit", async () => {
    const now = () => 1_000_000;
    const a = new LocalRateLimiter(now);
    const b = new LocalRateLimiter(now);
    const allowed = (await allowedOutOf(() => a.take("k", 60), 15)) + (await allowedOutOf(() => b.take("k", 60), 15));
    expect(allowed).toBe(20);
  });

  it("refills at the configured rate", async () => {
    let t = 0;
    const limiter = new LocalRateLimiter(() => t);
    expect(await allowedOutOf(() => limiter.take("k", 60), 10)).toBe(10);
    t += 1000; // 60 a minute is one a second
    expect(await allowedOutOf(() => limiter.take("k", 60), 3)).toBe(1);
  });
});
