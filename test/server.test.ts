import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createKey, lookupKey } from "../src/auth.ts";
import { Breakers } from "../src/breaker.ts";
import { Budgets, CheckThenCharge } from "../src/budget.ts";
import { loadConfig } from "../src/config.ts";
import { RedisRateLimiter } from "../src/ratelimit.ts";
import type { Redis } from "../src/redis.ts";
import { createGateway, type Deps } from "../src/server.ts";
import { startRedis } from "./redis.ts";

let env: Awaited<ReturnType<typeof startRedis>>;
let redis: Redis;
beforeAll(async () => {
  env = await startRedis();
  redis = await env.connect();
});
afterAll(async () => env?.stop());

function deps(overrides: Partial<Deps> = {}): Deps {
  return {
    // Providers on a port nothing listens on: these tests stop before routing, or expect it to fail.
    config: loadConfig({ PROVIDERS: "primary=http://127.0.0.1:1/v1/messages", ALIASES: "fast=primary" }),
    breakers: new Breakers(5, 5000),
    budgets: new Budgets(redis),
    checkThenCharge: new CheckThenCharge(redis),
    pingRedis: async () => void (await redis.ping()),
    lookupKey: (raw) => lookupKey(redis, raw),
    limiter: new RedisRateLimiter(redis),
    ...overrides,
  };
}

async function withGateway(d: Deps, run: (base: string) => Promise<void>) {
  const server = createGateway(d);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  try {
    await run(`http://127.0.0.1:${port}`);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

const valid = { model: "fast", max_tokens: 100, messages: [{ role: "user", content: "hi" }] };
const post = (base: string, body: unknown, key?: string) =>
  fetch(`${base}/v1/messages`, {
    method: "POST",
    headers: { "content-type": "application/json", ...(key ? { authorization: `Bearer ${key}` } : {}) },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });

describe("health", () => {
  it("is live, and ready only when Redis answers", async () => {
    await withGateway(deps(), async (base) => {
      expect((await fetch(`${base}/healthz`)).status).toBe(200);
      expect((await fetch(`${base}/readyz`)).status).toBe(200);
    });
    await withGateway(deps({ pingRedis: async () => { throw new Error("refused"); } }), async (base) => {
      expect((await fetch(`${base}/readyz`)).status).toBe(503);
    });
  });
});

describe("POST /v1/messages", () => {
  it("refuses a missing or unknown key with 401", async () => {
    await withGateway(deps(), async (base) => {
      expect((await post(base, valid)).status).toBe(401);
      const res = await post(base, valid, "gw_not-a-real-key");
      expect(res.status).toBe(401);
      expect(await res.json()).toMatchObject({ error: { type: "authentication_error" } });
    });
  });

  it("rate-limits per key with 429 and Retry-After", async () => {
    const { raw } = await createKey(redis, { name: "limited", rpm: 6, dailyTokens: 1e6 }); // a bucket of 1
    await withGateway(deps(), async (base) => {
      expect((await post(base, valid, raw)).status).toBe(503); // through to routing; no provider is running
      const limited = await post(base, valid, raw);
      expect(limited.status).toBe(429);
      expect(Number(limited.headers.get("retry-after"))).toBeGreaterThanOrEqual(1);
      expect(await limited.json()).toMatchObject({ error: { type: "rate_limited" } });
    });
  });

  it("rejects malformed requests with 400 and says why", async () => {
    const { raw } = await createKey(redis, { name: "app", rpm: 600, dailyTokens: 1e6 });
    await withGateway(deps(), async (base) => {
      expect((await post(base, "{not json", raw)).status).toBe(400);
      const res = await post(base, { ...valid, max_tokens: 0 }, raw);
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ error: { message: expect.stringContaining("max_tokens") } });
      expect((await post(base, { ...valid, messages: [{ role: "system", content: "x" }] }, raw)).status).toBe(400);
    });
  });

  it("turns an unexpected failure into a 500 instead of a hanging socket", async () => {
    await withGateway(deps({ lookupKey: async () => { throw new Error("redis went away"); } }), async (base) => {
      const res = await post(base, valid, "gw_any");
      expect(res.status).toBe(500);
      expect(await res.json()).toMatchObject({ error: { type: "api_error" } });
    });
  });
});
