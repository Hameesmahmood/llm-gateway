import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Budgets, CheckThenCharge, secondsUntilReset } from "../src/budget.ts";
import type { Redis } from "../src/redis.ts";
import { startRedis } from "./redis.ts";

let env: Awaited<ReturnType<typeof startRedis>>;
let redis: Redis;
let next = 0;
const freshKey = () => `key_test${next++}`;

beforeAll(async () => {
  env = await startRedis();
  redis = await env.connect();
});
afterAll(async () => env?.stop());

describe("reserve, then settle", () => {
  it("never lets 200 concurrent reservations past the limit", async () => {
    const budgets = new Budgets(redis);
    const key = freshKey();
    // Room for 10 requests of 1,000 tokens; 200 arrive at once.
    const results = await Promise.all(
      Array.from({ length: 200 }, (_, i) => budgets.reserve(key, 10_000, 1_000, 60_000, `r${i}`)),
    );
    expect(results.filter((r) => r.ok)).toHaveLength(10);
    expect(results.filter((r) => !r.ok && r.reason === "busy")).toHaveLength(190);
    expect(await budgets.state(key)).toEqual({ spent: 0, reserved: 10_000 });
  });

  it("charges what was used and releases the rest", async () => {
    const budgets = new Budgets(redis);
    const key = freshKey();
    const r = await budgets.reserve(key, 10_000, 4_000, 60_000, "a");
    expect(await budgets.settle(r.ok ? r.reservation : null!, 1_200)).toBe("settled");
    expect(await budgets.state(key)).toEqual({ spent: 1_200, reserved: 0 });
  });

  it("settles once, however many times it's called", async () => {
    const budgets = new Budgets(redis);
    const key = freshKey();
    const r = await budgets.reserve(key, 10_000, 4_000, 60_000, "a");
    const reservation = r.ok ? r.reservation : null!;
    expect(await budgets.settle(reservation, 500)).toBe("settled");
    expect(await budgets.settle(reservation, 500)).toBe("already_settled");
    expect((await budgets.state(key)).spent).toBe(500);
  });

  it("stops counting a reservation nobody settled once it expires, and still charges a late settle", async () => {
    const budgets = new Budgets(redis);
    const key = freshKey();
    const leaked = await budgets.reserve(key, 5_000, 5_000, 200, "crashed");
    expect(leaked.ok).toBe(true);
    expect(await budgets.reserve(key, 5_000, 1_000, 60_000, "blocked")).toEqual({ ok: false, reason: "busy" });
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(await budgets.state(key)).toEqual({ spent: 0, reserved: 0 });
    expect((await budgets.reserve(key, 5_000, 1_000, 60_000, "now fits")).ok).toBe(true);
    // The gateway that "crashed" comes back and settles: charged, nothing refunded twice.
    expect(await budgets.settle(leaked.ok ? leaked.reservation : null!, 300)).toBe("expired");
    expect(await budgets.state(key)).toEqual({ spent: 300, reserved: 1_000 });
  });

  it("settles on the day the reservation was made, even after midnight", async () => {
    let day = "2026-12-09";
    const budgets = new Budgets(redis, () => day);
    const key = freshKey();
    const r = await budgets.reserve(key, 10_000, 2_000, 60_000, "late");
    day = "2026-12-10";
    await budgets.settle(r.ok ? r.reservation : null!, 700);
    expect(await budgets.state(key, "2026-12-09")).toEqual({ spent: 700, reserved: 0 });
    expect(await budgets.state(key, "2026-12-10")).toEqual({ spent: 0, reserved: 0 });
  });

  it("says why it refused: spent for today, busy with in-flight reservations, or too large ever to fit", async () => {
    const budgets = new Budgets(redis);
    const key = freshKey();
    expect(await budgets.reserve(key, 1_000, 1_500, 60_000, "huge")).toEqual({ ok: false, reason: "too_large" });
    const held = await budgets.reserve(key, 1_000, 800, 60_000, "held");
    expect(await budgets.reserve(key, 1_000, 300, 60_000, "waits")).toEqual({ ok: false, reason: "busy" });
    await budgets.settle(held.ok ? held.reservation : null!, 800);
    expect(await budgets.reserve(key, 1_000, 300, 60_000, "late")).toEqual({ ok: false, reason: "exhausted" });
  });

  it("gives the time to the next UTC midnight for Retry-After", () => {
    expect(secondsUntilReset(new Date("2026-12-09T23:59:00Z"))).toBe(60);
  });
});

describe("switched off: check, then charge", () => {
  it("lets concurrent requests overspend", async () => {
    const racy = new CheckThenCharge(redis);
    const key = freshKey();
    // The same 200 requests and the same room for 10: every check runs before any charge lands.
    const passed = (await Promise.all(Array.from({ length: 200 }, () => racy.check(key, 10_000, 1_000)))).filter(Boolean);
    await Promise.all(passed.map(() => racy.charge(key, 1_000)));
    expect(passed.length).toBeGreaterThan(10);
    expect(Number(await redis.get(`budget:${key}:${new Date().toISOString().slice(0, 10)}:spent`))).toBeGreaterThan(10_000);
  });
});
