// An open-model load generator: request i is sent at start + i / rate, whether or not earlier ones have
// finished, so a slow gateway can't slow the load down and hide its own latency. (k6 handles server-sent
// events poorly, and this is small.)
//
// Every request gets an id (`r<i>`) and its scheduled send time (x-scheduled-at). The mock decides each
// request's fault from the run's seed and that id, so every mode of an experiment faces the same faults
// on the same requests. Whether a request streams is decided the same way.
import { createHash } from "node:crypto";
import { performance } from "node:perf_hooks";
import { SseParser } from "../src/sse.ts";

export interface LoadOptions {
  /** Base URLs to send to, used in turn (two for the two-instance limiter run). */
  targets: string[];
  apiKey?: string;
  ratePerSecond: number;
  durationMs: number;
  /** Epoch milliseconds of request 0's send time; shared with the mocks so an outage lands on time. */
  startAt: number;
  seed: string;
  /** The share of requests that stream, 0 to 1. */
  streamShare: number;
  model?: string;
  maxTokens?: number;
  temperature?: number;
  /** Above the gateway's 15-second deadline, so the gateway always gives up first. */
  clientTimeoutMs?: number;
  idPrefix?: string;
  /** The path to post to; `/v1/messages` on the gateway and on the mock alike. */
  path?: string;
  /** The prompt for request i; by default every prompt is different. */
  prompt?: (i: number) => string;
  /** Extra headers for request i. */
  headers?: (i: number) => Record<string, string>;
}

export interface RequestResult {
  id: string;
  i: number;
  target: string;
  stream: boolean;
  /** Milliseconds after the run's start. */
  scheduledMs: number;
  /** Actual send time minus scheduled send time: an open model only while this stays near zero. */
  sendLagMs: number;
  /** 0 when no response arrived (a network error or the client's own timeout). */
  status: number;
  ok: boolean;
  errorType: string | null;
  provider: string | null;
  attempts: number | null;
  cache: string | null;
  degraded: string | null;
  /** Streams: until the first content_block_delta. Non-streamed: null (see totalMs). */
  ttftMs: number | null;
  totalMs: number;
  outputChars: number;
}

/** Deterministic in (seed, id): the same request streams in every mode. */
export function streams(seed: string, id: string, share: number): boolean {
  return createHash("sha256").update(`${seed}|${id}|stream`).digest().readUInt32BE(0) / 2 ** 32 < share;
}

// Epoch milliseconds at sub-millisecond resolution, anchored to Date.now() when the module loads. Not
// performance.timeOrigin: on macOS it differed from Date.now() by 35 to 176 ms, and the gateway and
// mocks use Date.now().
const anchor = Date.now() - performance.now();
const now = () => anchor + performance.now();

async function one(options: LoadOptions, i: number, scheduledAt: number): Promise<RequestResult> {
  const id = `${options.idPrefix ?? "r"}${i}`;
  const target = options.targets[i % options.targets.length]!;
  const stream = streams(options.seed, id, options.streamShare);
  const sentAt = now();
  const result: RequestResult = {
    id, i, target, stream,
    scheduledMs: scheduledAt - options.startAt,
    sendLagMs: sentAt - scheduledAt,
    status: 0, ok: false, errorType: null, provider: null, attempts: null, cache: null, degraded: null,
    ttftMs: null, totalMs: 0, outputChars: 0,
  };
  const headers: Record<string, string> = {
    "content-type": "application/json",
    "x-request-id": id,
    "x-scheduled-at": String(Math.round(scheduledAt)),
    ...options.headers?.(i),
  };
  if (options.apiKey) headers.authorization = `Bearer ${options.apiKey}`;
  const prompt = options.prompt?.(i) ?? `Question ${i}: summarise the ledger for batch ${i % 97}.`;
  try {
    const res = await fetch(`${target}${options.path ?? "/v1/messages"}`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        model: options.model ?? "fast",
        max_tokens: options.maxTokens ?? 256,
        temperature: options.temperature ?? 0.7,
        stream,
        messages: [{ role: "user", content: prompt }],
      }),
      signal: AbortSignal.timeout(options.clientTimeoutMs ?? 25_000),
    });
    result.status = res.status;
    result.provider = res.headers.get("x-gateway-provider");
    const attempts = res.headers.get("x-gateway-attempts");
    result.attempts = attempts === null ? null : Number(attempts);
    result.cache = res.headers.get("x-gateway-cache");
    result.degraded = res.headers.get("x-gateway-degraded");

    if (res.ok && stream && (res.headers.get("content-type") ?? "").startsWith("text/event-stream")) {
      const parser = new SseParser();
      const decoder = new TextDecoder();
      let stopped = false;
      for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
        for (const event of parser.push(decoder.decode(chunk, { stream: true }))) {
          if (event.event === "content_block_delta") {
            result.ttftMs ??= now() - sentAt;
            result.outputChars += (JSON.parse(event.data).delta?.text ?? "").length;
          } else if (event.event === "error") {
            result.errorType = JSON.parse(event.data).error?.type ?? "stream_error";
          } else if (event.event === "message_stop") {
            stopped = true;
          }
        }
      }
      result.ok = stopped && !result.errorType;
      if (!stopped && !result.errorType) result.errorType = "stream_incomplete";
    } else {
      const body = (await res.json().catch(() => null)) as Record<string, any> | null;
      if (res.ok) {
        const text = body?.content?.[0]?.text;
        result.ok = typeof text === "string";
        result.outputChars = typeof text === "string" ? text.length : 0;
        if (!result.ok) result.errorType = "bad_body";
      } else {
        result.errorType = body?.error?.type ?? `http_${res.status}`;
      }
    }
  } catch (error) {
    const name = (error as Error).name;
    result.errorType = name === "TimeoutError" ? "client_timeout" : "network";
  }
  result.totalMs = now() - sentAt;
  return result;
}

/** Sends the whole schedule and resolves when every request has finished. */
export async function runLoad(options: LoadOptions): Promise<RequestResult[]> {
  const count = Math.floor((options.durationMs / 1000) * options.ratePerSecond);
  const gap = 1000 / options.ratePerSecond;
  const pending: Promise<RequestResult>[] = [];
  for (let i = 0; i < count; i++) {
    const scheduledAt = options.startAt + i * gap;
    // Sleep until just before the send time, then spin the last millisecond: setTimeout alone is
    // late by a millisecond or more, and the lag is recorded. (A longer spin was tried and reverted:
    // it didn't remove the occasional 10 to 60 ms stall, and it blocks the loop that times responses.)
    const wait = scheduledAt - now() - 1;
    if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
    while (now() < scheduledAt) { /* the last millisecond */ }
    pending.push(one(options, i, scheduledAt));
  }
  return Promise.all(pending);
}
