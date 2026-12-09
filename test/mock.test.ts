import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { createMockProvider, type MockOptions, planRequest } from "../mock/provider.ts";

const opened: { close: () => void }[] = [];
afterEach(() => opened.splice(0).forEach((s) => s.close()));

async function start(options: MockOptions) {
  const mock = createMockProvider(options);
  await new Promise<void>((resolve) => mock.server.listen(0, "127.0.0.1", resolve));
  opened.push(mock.server);
  const { port } = mock.server.address() as AddressInfo;
  return { ...mock, url: `http://127.0.0.1:${port}/v1/messages` };
}

function call(url: string, id: string, init: { stream?: boolean; scheduledAt?: number; signal?: AbortSignal } = {}) {
  return fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", "x-request-id": id, "x-scheduled-at": String(init.scheduledAt ?? 0) },
    body: JSON.stringify({ model: "m", max_tokens: 200, stream: init.stream ?? false, messages: [{ role: "user", content: "Where is my parcel?" }] }),
    signal: init.signal,
  });
}

const base: MockOptions = { name: "primary", seed: "s1", firstTokenMs: [5, 10], chunkMs: [1, 2] };

describe("plans are decided per request", () => {
  it("are the same for the same request id, whatever the order", () => {
    const options = { ...base, faults: { error: 0.3, hang: 0.2 } };
    const forward = ["a", "b", "c", "d"].map((id) => planRequest(options, id, 0, 200));
    const backward = ["d", "c", "b", "a"].map((id) => planRequest(options, id, 0, 200)).reverse();
    expect(forward).toEqual(backward);
  });

  it("differ between providers, so a fallback doesn't fail on the same requests", () => {
    const faults = { error: 0.5 };
    const ids = Array.from({ length: 200 }, (_, i) => `r${i}`);
    const primary = ids.map((id) => planRequest({ ...base, faults }, id, 0, 200).fault);
    const fallback = ids.map((id) => planRequest({ ...base, name: "fallback", faults }, id, 0, 200).fault);
    const bothFail = ids.filter((_, i) => primary[i] === "error" && fallback[i] === "error").length;
    expect(bothFail).toBeGreaterThan(30); // about a quarter, as for independent faults
    expect(bothFail).toBeLessThan(70);
  });

  it("put the outage by scheduled time", () => {
    const options = { ...base, runStartMs: 1000, faults: { outage: { fromMs: 100, toMs: 200, mode: "fast" as const } } };
    expect(planRequest(options, "x", 1099, 200).fault).toBe("ok");
    expect(planRequest(options, "x", 1100, 200).fault).toBe("outage");
    expect(planRequest(options, "x", 1200, 200).fault).toBe("ok");
  });
});

describe("over HTTP", () => {
  it("answers with usage that matches what it billed", async () => {
    const mock = await start(base);
    const res = await call(mock.url, "ok-1");
    const body = (await res.json()) as { usage: { input_tokens: number; output_tokens: number } };
    expect(res.status).toBe(200);
    expect(mock.records.get("ok-1")).toMatchObject({ completed: true, inputTokensBilled: body.usage.input_tokens, outputTokensBilled: body.usage.output_tokens });
  });

  it("answers a malformed body with 400 and keeps serving", async () => {
    const mock = await start(base);
    const bad = await fetch(mock.url, { method: "POST", body: "{nope" });
    expect(bad.status).toBe(400);
    expect((await call(mock.url, "after-bad")).status).toBe(200);
  });

  it("fails fast in a fast outage and hangs in a hanging one", async () => {
    const fast = await start({ ...base, faults: { outage: { fromMs: 0, toMs: 1e12, mode: "fast" } } });
    expect((await call(fast.url, "o1")).status).toBe(503);
    const hanging = await start({ ...base, faults: { outage: { fromMs: 0, toMs: 1e12, mode: "hang" } } });
    await expect(call(hanging.url, "o2", { signal: AbortSignal.timeout(150) })).rejects.toThrow();
    expect(hanging.records.get("o2")).toMatchObject({ fault: "outage", inputTokensBilled: 0, outputTokensBilled: 0 });
  });

  it("drops a stream after its first chunk", async () => {
    const mock = await start({ ...base, faults: { dropAfterFirstChunk: 1 } });
    const res = await call(mock.url, "d1", { stream: true });
    await expect(res.text()).rejects.toThrow(); // the body ends early: the connection was destroyed
    expect(mock.records.get("d1")?.completed).toBe(false);
  });

  it("stops generating when the client disconnects, and bills only what it produced", async () => {
    const mock = await start({ ...base, slowChunkMs: 50, faults: { slow: 1 } });
    const controller = new AbortController();
    const res = await call(mock.url, "slow-1", { stream: true, signal: controller.signal });
    const reader = res.body!.getReader();
    await reader.read(); // the first chunk
    controller.abort();
    await new Promise((resolve) => setTimeout(resolve, 200));
    const billed = mock.records.get("slow-1")!;
    expect(billed.disconnected).toBe(true);
    expect(billed.completed).toBe(false);
    const afterAbort = billed.outputTokensBilled;
    expect(afterAbort).toBeLessThan(planRequest({ ...base, faults: { slow: 1 } }, "slow-1", 0, 200).outputTokens);
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(billed.outputTokensBilled).toBe(afterAbort); // nothing more after the disconnect
  });
});
