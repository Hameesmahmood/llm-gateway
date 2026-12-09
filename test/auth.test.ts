import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createKey, hashKey, KEY_PREFIX, lookupKey, parseBearer } from "../src/auth.ts";
import type { Redis } from "../src/redis.ts";
import { startRedis } from "./redis.ts";

let env: Awaited<ReturnType<typeof startRedis>>;
let redis: Redis;
beforeAll(async () => {
  env = await startRedis();
  redis = await env.connect();
});
afterAll(async () => env?.stop());

describe("API keys", () => {
  it("are found by the raw key, and only their hash is stored", async () => {
    const { raw, key } = await createKey(redis, { name: "app", rpm: 60, dailyTokens: 100_000 });
    expect(raw.startsWith(KEY_PREFIX)).toBe(true);
    expect(await lookupKey(redis, raw)).toEqual(key);
    const stored = await redis.keys("apikey:*");
    expect(stored).toContain(`apikey:${hashKey(raw)}`);
    const everything = JSON.stringify(await Promise.all(stored.map((k) => redis.hGetAll(k))));
    expect(everything).not.toContain(raw);
  });

  it("don't match a near miss", async () => {
    const { raw } = await createKey(redis, { name: "app", rpm: 60, dailyTokens: 100_000 });
    expect(await lookupKey(redis, raw.slice(0, -1) + (raw.endsWith("A") ? "B" : "A"))).toBeNull();
  });

  it("are read from a Bearer header only", () => {
    expect(parseBearer("Bearer gw_abc")).toBe("gw_abc");
    expect(parseBearer("bearer gw_abc")).toBe("gw_abc");
    expect(parseBearer("Basic dXNlcg==")).toBeNull();
    expect(parseBearer(undefined)).toBeNull();
  });
});
