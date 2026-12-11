// End to end: the gateway against real mock providers over HTTP, with Redis in Testcontainers and the
// timeouts shrunk so a hang costs 150 ms, not a second.
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { createMockProvider, type MockOptions } from "../mock/provider.ts";
import { createKey, lookupKey } from "../src/auth.ts";
import { Breakers } from "../src/breaker.ts";
import { Budgets, CheckThenCharge } from "../src/budget.ts";
import { ResponseCache } from "../src/cache.ts";
import { loadConfig } from "../src/config.ts";
import { RedisRateLimiter } from "../src/ratelimit.ts";
import type { Redis } from "../src/redis.ts";
import { createGateway } from "../src/server.ts";
import { SseParser } from "../src/sse.ts";
import { startRedis } from "./redis.ts";

let env: Awaited<ReturnType<typeof startRedis>>;
let redis: Redis;
beforeAll(async () => {
  env = await startRedis();
  redis = await env.connect();
});
afterAll(async () => env?.stop());

const servers: Server[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => new Promise((resolve) => { s.closeAllConnections(); s.close(resolve); })));
});

async function listen(server: Server): Promise<string> {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  servers.push(server);
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

const fastMock: Omit<MockOptions, "name"> = { seed: "t", firstTokenMs: [5, 10], chunkMs: [1, 3], slowChunkMs: 60 };

async function setup(options: { primary?: Partial<MockOptions>; secondary?: Partial<MockOptions>; env?: Record<string, string>; dailyTokens?: number } = {}) {
  const primary = createMockProvider({ ...fastMock, name: "primary", ...options.primary });
  const secondary = createMockProvider({ ...fastMock, name: "secondary", ...options.secondary });
  const p = await listen(primary.server);
  const s = await listen(secondary.server);
  const config = loadConfig({
    PROVIDERS: `primary=${p}/v1/messages;secondary=${s}/v1/messages`,
    ALIASES: "fast=primary,secondary",
    TIMEOUT_FIRST_TOKEN_MS: "150",
    TIMEOUT_IDLE_MS: "150",
    TIMEOUT_ATTEMPT_MS: "400",
    TIMEOUT_DEADLINE_MS: "2000",
    BREAKER_FAILURES: "3",
    BREAKER_OPEN_MS: "300",
    DEBUG_ENDPOINTS: "on",
    ...options.env,
  });
  const breakers = new Breakers(config.breaker.failures, config.breaker.openMs);
  const budgets = new Budgets(redis);
  const gateway = createGateway({
    config,
    breakers,
    budgets,
    checkThenCharge: new CheckThenCharge(redis),
    pingRedis: async () => {},
    lookupKey: (raw) => lookupKey(redis, raw),
    limiter: new RedisRateLimiter(redis),
    attempts: [],
    cache: config.cache ? new ResponseCache(redis, config.cacheTtlMs) : undefined,
  });
  const base = await listen(gateway);
  const { raw, key } = await createKey(redis, { name: "t", rpm: 6000, dailyTokens: options.dailyTokens ?? 10_000_000 });
  let n = 0;
  const send = (body: Record<string, unknown> = {}, id = `req-${n++}`, headers: Record<string, string> = {}, apiKey = raw) =>
    fetch(`${base}/v1/messages`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${apiKey}`, "x-request-id": id, ...headers },
      body: JSON.stringify({ model: "fast", max_tokens: 64, messages: [{ role: "user", content: "Where is my parcel?" }], ...body }),
    });
  return { primary, secondary, breakers, budgets, key, base, send };
}

async function readStream(res: Response) {
  const parser = new SseParser();
  const events: string[] = [];
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    events.push(...parser.push(decoder.decode(value, { stream: true })).map((e) => e.event));
  }
  return events;
}

describe("routing a non-streamed request", () => {
  it("answers from the primary when it's healthy", async () => {
    const t = await setup();
    const res = await t.send();
    expect(res.status).toBe(200);
    expect(res.headers.get("x-gateway-provider")).toBe("primary");
    expect(res.headers.get("x-gateway-attempts")).toBe("1");
    const body = (await res.json()) as { content: { text: string }[]; usage: { output_tokens: number } };
    expect(body.content[0]!.text.length).toBeGreaterThan(0);
    expect(body.usage.output_tokens).toBeGreaterThan(0);
  });

  it("falls back when the primary fails fast", async () => {
    const t = await setup({ primary: { faults: { error: 1 } } });
    const res = await t.send();
    expect(res.status).toBe(200);
    expect(res.headers.get("x-gateway-provider")).toBe("secondary");
    expect(res.headers.get("x-gateway-attempts")).toBe("2");
  });

  it("falls back when the primary hangs, after the first-token timeout", async () => {
    const t = await setup({ primary: { faults: { hang: 1 } } });
    const started = Date.now();
    const res = await t.send();
    expect(res.status).toBe(200);
    expect(res.headers.get("x-gateway-provider")).toBe("secondary");
    expect(Date.now() - started).toBeGreaterThanOrEqual(140);
  });

  it("rescues an upstream stream that drops, because nothing has reached the client yet", async () => {
    const t = await setup({ primary: { faults: { dropAfterFirstChunk: 1 } } });
    const res = await t.send();
    expect(res.status).toBe(200);
    expect(res.headers.get("x-gateway-provider")).toBe("secondary");
  });

  it("cuts a slow attempt off at the attempt limit and falls back, wasting what it was billed", async () => {
    // A slow generation: a chunk every 60 ms, so 64 tokens take about 800 ms, past the 400 ms attempt limit.
    const t = await setup({ primary: { faults: { slow: 1 } } });
    const res = await t.send({}, "slow-1");
    expect(res.status).toBe(200);
    expect(res.headers.get("x-gateway-provider")).toBe("secondary");
    const billed = t.primary.records.get("slow-1")!;
    expect(billed.disconnected).toBe(true);
    expect(billed.outputTokensBilled).toBeGreaterThan(0); // spent on an answer nobody got
  });

  it("doesn't fall back when fallback is switched off", async () => {
    const t = await setup({ primary: { faults: { error: 1 } }, env: { FALLBACK: "off" } });
    const res = await t.send();
    expect(res.status).toBe(503);
    expect(t.secondary.records.size).toBe(0);
  });

  it("answers 503 with Retry-After when every provider fails", async () => {
    const t = await setup({ primary: { faults: { error: 1 } }, secondary: { faults: { error: 1 } } });
    const res = await t.send();
    expect(res.status).toBe(503);
    expect(res.headers.get("retry-after")).toBe("1");
  });
});

describe("the circuit breaker", () => {
  it("opens after consecutive failures, skips the primary, then probes it once and reopens while it's still failing", async () => {
    const t = await setup({ primary: { faults: { error: 1 } }, env: { BREAKER_OPEN_MS: "1000" } });
    for (let i = 0; i < 3; i++) expect((await t.send()).status).toBe(200); // each falls back
    expect(t.primary.records.size).toBe(3);
    for (let i = 0; i < 5; i++) await t.send();
    expect(t.primary.records.size).toBe(3); // open: the primary isn't even tried
    await new Promise((resolve) => setTimeout(resolve, 1050));
    await t.send(); // the half-open probe
    expect(t.primary.records.size).toBe(4);
    const states = (await (await fetch(`${t.base}/debug/breakers`)).json()) as { transitions: { to: string }[] };
    expect(states.transitions.map((x) => x.to)).toEqual(["open", "half_open", "open"]);
  });

  it("closes once the probe succeeds, after an outage ends", async () => {
    // A fast outage for the first 300 ms of the run, by scheduled time; then the primary is healthy.
    const t = await setup({ primary: { runStartMs: Date.now(), faults: { outage: { fromMs: 0, toMs: 300, mode: "fast" } } } });
    for (let i = 0; i < 3; i++) await t.send();
    await new Promise((resolve) => setTimeout(resolve, 400)); // past the outage and the 300 ms open period
    const res = await t.send();
    expect(res.headers.get("x-gateway-provider")).toBe("primary");
    const states = (await (await fetch(`${t.base}/debug/breakers`)).json()) as { transitions: { to: string }[] };
    expect(states.transitions.map((x) => x.to)).toEqual(["open", "half_open", "closed"]);
  });

  it("closes at the probe's first token, without waiting for a slow stream to finish", async () => {
    // A fast outage for 300 ms, then every request is slow: 60 ms a chunk, about 800 ms in all.
    const t = await setup({ primary: { runStartMs: Date.now(), faults: { outage: { fromMs: 0, toMs: 300, mode: "fast" }, slow: 1 } } });
    for (let i = 0; i < 3; i++) await t.send();
    await new Promise((resolve) => setTimeout(resolve, 400));
    const probe = await t.send({ stream: true });
    expect(probe.headers.get("x-gateway-provider")).toBe("primary");
    const states = (await (await fetch(`${t.base}/debug/breakers`)).json()) as { transitions: { to: string }[] };
    expect(states.transitions.map((x) => x.to)).toEqual(["open", "half_open", "closed"]);
    expect(t.primary.records.get("req-3")!.completed).toBe(false); // still streaming
    expect((await readStream(probe)).at(-1)).toBe("message_stop");
  });

  it("when switched off, keeps sending every request to the failing primary", async () => {
    const t = await setup({ primary: { faults: { error: 1 } }, env: { BREAKER: "off" } });
    for (let i = 0; i < 8; i++) await t.send();
    expect(t.primary.records.size).toBe(8);
  });
});

describe("streaming", () => {
  it("forwards the provider's events and ends with message_stop", async () => {
    const t = await setup();
    const res = await t.send({ stream: true });
    expect(res.headers.get("content-type")).toBe("text/event-stream");
    const events = await readStream(res);
    expect(events[0]).toBe("message_start");
    expect(events.at(-1)).toBe("message_stop");
  });

  it("can't rescue a stream that breaks after its first byte: it ends with an error event", async () => {
    const t = await setup({ primary: { faults: { dropAfterFirstChunk: 1 } } });
    const res = await t.send({ stream: true });
    expect(res.headers.get("x-gateway-provider")).toBe("primary");
    const events = await readStream(res);
    expect(events.at(-1)).toBe("error");
    expect(t.secondary.records.size).toBe(0);
  });

  it("aborts the upstream call when the client disconnects", async () => {
    const t = await setup({ primary: { faults: { slow: 1 } } });
    const controller = new AbortController();
    const res = await t.send({ stream: true }, "leaves-1");
    const reader = res.body!.getReader();
    await reader.read();
    await reader.cancel();
    controller.abort();
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(t.primary.records.get("leaves-1")?.disconnected).toBe(true);
  });
});

describe("budgets around each attempt", () => {
  it("charges what the provider reported on success", async () => {
    const t = await setup();
    const res = await t.send();
    const body = (await res.json()) as { usage: { input_tokens: number; output_tokens: number } };
    const state = await t.budgets.state(t.key.id);
    expect(state).toEqual({ spent: body.usage.input_tokens + body.usage.output_tokens, reserved: 0 });
  });

  it("logs every attempt with what it was charged, for the ledger comparison", async () => {
    const t = await setup({ primary: { faults: { error: 1 } } });
    const res = await t.send({}, "logged");
    const body = (await res.json()) as { usage: { input_tokens: number; output_tokens: number } };
    const { attempts } = (await (await fetch(`${t.base}/debug/attempts`)).json()) as { attempts: { provider: string; outcome: string; charged: number }[] };
    expect(attempts.map(({ provider, outcome, charged }) => ({ provider, outcome, charged }))).toEqual([
      { provider: "primary", outcome: "status_500", charged: 0 },
      { provider: "secondary", outcome: "ok", charged: body.usage.input_tokens + body.usage.output_tokens },
    ]);
  });

  it("charges an abandoned attempt its full reservation, and nothing for a fast failure", async () => {
    const hang = await setup({ primary: { faults: { hang: 1 } }, secondary: { faults: { hang: 1 } } });
    expect((await hang.send()).status).toBe(503);
    const reservation = Math.ceil("Where is my parcel?".length / 4) + 4 + 64;
    expect((await hang.budgets.state(hang.key.id)).spent).toBe(2 * reservation);
    const fast = await setup({ primary: { faults: { error: 1 } }, secondary: { faults: { error: 1 } } });
    await fast.send();
    expect((await fast.budgets.state(fast.key.id)).spent).toBe(0);
  });

  it("charges every call, even when a client reuses its x-request-id", async () => {
    const t = await setup();
    const first = (await (await t.send({}, "same-id")).json()) as { usage: { input_tokens: number; output_tokens: number } };
    const second = (await (await t.send({}, "same-id")).json()) as { usage: { input_tokens: number; output_tokens: number } };
    const used = (u: { input_tokens: number; output_tokens: number }) => u.input_tokens + u.output_tokens;
    expect(await t.budgets.state(t.key.id)).toEqual({ spent: used(first.usage) + used(second.usage), reserved: 0 });
  });

  it("refuses with budget_exhausted once today's budget is spent", async () => {
    // Each request reserves 9 + 64 = 73 tokens and uses at least 29, so a second can't fit in 100.
    const t = await setup({ dailyTokens: 100 });
    expect((await t.send()).status).toBe(200);
    const refused = await t.send();
    expect(refused.status).toBe(429);
    expect(await refused.json()).toMatchObject({ error: { type: "budget_exhausted" } });
    expect(Number(refused.headers.get("retry-after"))).toBeGreaterThan(0);
  });

  it("answers 400 when a request could never fit the daily budget", async () => {
    const t = await setup({ dailyTokens: 50 });
    const res = await t.send();
    expect(res.status).toBe(400);
  });
});

describe("the response cache", () => {
  const deterministic = { temperature: 0 };

  it("answers a repeated deterministic request from the cache, at no cost to the budget", async () => {
    const t = await setup();
    const first = await t.send(deterministic);
    expect(first.headers.get("x-gateway-cache")).toBe("miss");
    const firstBody = (await first.json()) as { content: { text: string }[] };
    const spent = (await t.budgets.state(t.key.id)).spent;
    const second = await t.send(deterministic);
    expect(second.headers.get("x-gateway-cache")).toBe("hit");
    const secondBody = (await second.json()) as { content: { text: string }[]; usage: unknown };
    expect(secondBody.content[0]!.text).toBe(firstBody.content[0]!.text);
    expect(secondBody.usage).toEqual({ input_tokens: 0, output_tokens: 0 });
    expect(t.primary.records.size).toBe(1);
    expect((await t.budgets.state(t.key.id)).spent).toBe(spent);
  });

  it("never serves one key's answer to another", async () => {
    const t = await setup();
    await (await t.send(deterministic)).json();
    const other = await createKey(redis, { name: "other", rpm: 6000, dailyTokens: 10_000_000 });
    const res = await t.send(deterministic, "other-1", {}, other.raw);
    expect(res.headers.get("x-gateway-cache")).toBe("miss");
    expect(t.primary.records.size).toBe(2);
  });

  it("doesn't serve sampled requests from the cache unless asked to", async () => {
    const t = await setup();
    await (await t.send({ temperature: 0.7 })).json();
    const again = await t.send({ temperature: 0.7 });
    expect(again.headers.get("x-gateway-cache")).toBeNull();
    await again.json();
    expect(t.primary.records.size).toBe(2);
    const forced = await t.send({ temperature: 0.7 }, "forced", { "x-gateway-cache": "on" });
    expect(forced.headers.get("x-gateway-cache")).toBe("hit");
  });

  it("doesn't cache streams", async () => {
    const t = await setup();
    await readStream(await t.send({ ...deterministic, stream: true }));
    const again = await t.send({ ...deterministic, stream: true });
    expect(again.headers.get("x-gateway-cache")).toBeNull();
    await readStream(again);
    expect(t.primary.records.size).toBe(2);
  });

  it("is off when switched off", async () => {
    const t = await setup({ env: { CACHE: "off" } });
    await (await t.send(deterministic)).json();
    const again = await t.send(deterministic);
    expect(again.headers.get("x-gateway-cache")).toBeNull();
    expect(t.primary.records.size).toBe(2);
  });
});

describe("degradation when every provider fails", () => {
  // Both providers go down 300 ms into the run, by scheduled time.
  const down = (runStartMs: number) => ({ runStartMs, faults: { outage: { fromMs: 300, toMs: 60_000, mode: "fast" as const } } });

  it("serves a stored answer to the same request, marked degraded", async () => {
    const now = Date.now();
    const t = await setup({ primary: down(now), secondary: down(now) });
    const before = await t.send({ temperature: 0.7 });
    const text = ((await before.json()) as { content: { text: string }[] }).content[0]!.text;
    await new Promise((resolve) => setTimeout(resolve, 350));
    const res = await t.send({ temperature: 0.7 });
    expect(res.status).toBe(200);
    expect(res.headers.get("x-gateway-degraded")).toBe("cached");
    expect(((await res.json()) as { content: { text: string }[] }).content[0]!.text).toBe(text);
  });

  it("answers 503 with Retry-After when there's nothing stored", async () => {
    const now = Date.now();
    const t = await setup({ primary: down(now), secondary: down(now) });
    await new Promise((resolve) => setTimeout(resolve, 350));
    const res = await t.send({ temperature: 0.7, messages: [{ role: "user", content: "Something never asked before" }] });
    expect(res.status).toBe(503);
    expect(res.headers.get("retry-after")).toBe("1");
    expect(res.headers.get("x-gateway-degraded")).toBeNull();
  });
});
