// A mock LLM provider, speaking the gateway's wire format over real HTTP, with faults set per run.
//
// Every random quantity for a request (its fault, first-token latency, chunk timing and response
// length) comes from a hash of the run's seed, the provider's name and the request's id. So every mode
// of an experiment faces the same faults on the same requests (a paired comparison), and the primary
// and the fallback fail on different requests. An outage is placed by the request's scheduled send
// time (x-scheduled-at), not by when it happens to arrive.
//
// Billing, which the wasted-spend measurement depends on: input tokens are billed once generation
// starts (at the first token); output tokens as they're generated, until the response ends or the
// client disconnects. Generation stops on disconnect. A hang never starts, so it bills nothing; a slow
// generation that the gateway abandons bills what it produced before it was cut off.
import { createHash } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";

export type Fault = "ok" | "error" | "rate_limited" | "hang" | "drop_after_first_chunk" | "slow" | "outage";

export interface Faults {
  /** Shares of requests, each between 0 and 1; whatever's left is "ok". */
  error: number;
  rateLimited: number;
  hang: number;
  dropAfterFirstChunk: number;
  slow: number;
  /** Down from `fromMs` to `toMs` after `runStartMs`, by scheduled send time. */
  outage?: { fromMs: number; toMs: number; mode: "fast" | "hang" };
}

export interface MockOptions {
  name: string;
  seed: string;
  faults?: Partial<Faults>;
  /** First-token latency and the gap between chunks, as [min, max] milliseconds. */
  firstTokenMs?: [number, number];
  chunkMs?: [number, number];
  /** The gap between chunks for a "slow" request. */
  slowChunkMs?: number;
  tokensPerChunk?: number;
  runStartMs?: number;
}

export interface RequestRecord {
  fault: Fault;
  inputTokensBilled: number;
  outputTokensBilled: number;
  completed: boolean;
  disconnected: boolean;
}

export interface Plan {
  fault: Fault;
  firstTokenMs: number;
  chunkMs: number;
  outputTokens: number;
}

const WORDS = ["parcel", "invoice", "ledger", "queue", "lease", "retry", "cache", "bucket", "stream", "token",
  "budget", "breaker", "timeout", "fallback", "replica", "shard", "index", "cursor", "batch", "commit"];

/** Uniform numbers in [0, 1), all from one hash of (seed, provider, request id). */
function uniforms(seed: string, name: string, requestId: string): number[] {
  const digest = createHash("sha256").update(`${seed}|${name}|${requestId}`).digest();
  return Array.from({ length: 8 }, (_, i) => digest.readUInt32BE(i * 4) / 2 ** 32);
}

const lerp = ([min, max]: [number, number], u: number) => min + (max - min) * u;

/** The mock's own count, by words, deliberately not the gateway's formula, so the gateway's estimate is
 * really an estimate and settlement has something to correct. */
export function inputTokens(messages: { content: string }[]): number {
  return messages.reduce((sum, m) => sum + Math.ceil(m.content.split(/\s+/).filter(Boolean).length * 1.3) + 3, 0);
}

/** What happens to one request: decided before it's handled, and the same in every run with this seed. */
export function planRequest(options: MockOptions, requestId: string, scheduledAt: number, maxTokens: number): Plan {
  const f: Faults = { error: 0, rateLimited: 0, hang: 0, dropAfterFirstChunk: 0, slow: 0, ...options.faults };
  const [u0 = 0, u1 = 0, u2 = 0, u3 = 0] = uniforms(options.seed, options.name, requestId);
  let fault: Fault = "ok";
  const start = options.runStartMs ?? 0;
  if (f.outage && scheduledAt >= start + f.outage.fromMs && scheduledAt < start + f.outage.toMs) {
    fault = "outage";
  } else {
    let edge = 0;
    for (const [share, name] of [[f.error, "error"], [f.rateLimited, "rate_limited"], [f.hang, "hang"],
      [f.dropAfterFirstChunk, "drop_after_first_chunk"], [f.slow, "slow"]] as const) {
      edge += share;
      if (u0 < edge) {
        fault = name;
        break;
      }
    }
  }
  return {
    fault,
    firstTokenMs: Math.round(lerp(options.firstTokenMs ?? [80, 250], u1)),
    chunkMs: fault === "slow" ? (options.slowChunkMs ?? 400) : Math.round(lerp(options.chunkMs ?? [15, 40], u2)),
    outputTokens: Math.max(1, Math.min(maxTokens, 20 + Math.floor(u3 * 180))),
  };
}

function send(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) {
  res.writeHead(status, { "content-type": "application/json", ...headers });
  res.end(JSON.stringify(body));
}

async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  return JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as Record<string, unknown>;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export function createMockProvider(options: MockOptions): { server: Server; records: Map<string, RequestRecord> } {
  const records = new Map<string, RequestRecord>();
  const tokensPerChunk = options.tokensPerChunk ?? 5;

  const server = createServer(async (req, res) => {
    try {
      await handle(req, res);
    } catch (error) {
      // One bad request must never take the mock down mid-experiment.
      if (res.headersSent) res.destroy();
      else send(res, 400, { type: "error", error: { type: "invalid_request_error", message: String(error) } });
    }
  });

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const path = (req.url ?? "/").split("?")[0];
    if (req.method === "GET" && path === "/stats") {
      return send(res, 200, Object.fromEntries(records));
    }
    if (req.method !== "POST" || path !== "/v1/messages") return send(res, 404, { type: "error" });

    const body = await readJson(req);
    const requestId = String(req.headers["x-request-id"] ?? `anon-${records.size}`);
    const scheduledAt = Number(req.headers["x-scheduled-at"] ?? Date.now());
    const messages = (body.messages ?? []) as { content: string }[];
    const plan = planRequest(options, requestId, scheduledAt, Number(body.max_tokens ?? 256));
    const record: RequestRecord = { fault: plan.fault, inputTokensBilled: 0, outputTokensBilled: 0, completed: false, disconnected: false };
    records.set(requestId, record);
    let gone = false;
    res.on("close", () => {
      if (!res.writableFinished) {
        gone = true;
        record.disconnected = true;
      }
    });

    const outageMode = options.faults?.outage?.mode;
    if (plan.fault === "error" || (plan.fault === "outage" && outageMode === "fast")) {
      return send(res, plan.fault === "error" ? 500 : 503, { type: "error", error: { type: "api_error", message: "mock failure" } });
    }
    if (plan.fault === "rate_limited") {
      return send(res, 429, { type: "error", error: { type: "rate_limit_error", message: "mock 429" } }, { "retry-after": "1" });
    }
    if (plan.fault === "hang" || plan.fault === "outage") return; // accept, never answer, until the client gives up

    await sleep(plan.firstTokenMs);
    if (gone) return;
    record.inputTokensBilled = inputTokens(messages);
    const stream = body.stream === true;
    const id = `msg_${requestId}`;
    const words: string[] = [];
    if (stream) {
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
      res.write(`event: message_start\ndata: ${JSON.stringify({ type: "message_start", message: { id, model: options.name, usage: { input_tokens: record.inputTokensBilled } } })}\n\n`);
    }
    for (let produced = 0; produced < plan.outputTokens; ) {
      const n = Math.min(tokensPerChunk, plan.outputTokens - produced);
      const chunk = Array.from({ length: n }, (_, i) => WORDS[(produced + i + requestId.length) % WORDS.length]).join(" ");
      produced += n;
      record.outputTokensBilled = produced;
      words.push(chunk);
      if (stream) {
        res.write(`event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", delta: { type: "text_delta", text: chunk + " " } })}\n\n`);
        if (plan.fault === "drop_after_first_chunk") {
          // The connection dies a moment after the first chunk is out. Destroying it straight away would
          // discard the chunk still in the buffer, and the client would see no response at all.
          await sleep(plan.chunkMs);
          res.destroy();
          return;
        }
      }
      await sleep(plan.chunkMs);
      if (gone) return; // generation stops when the client goes away; what was produced is billed
    }
    if (!stream && plan.fault === "drop_after_first_chunk") {
      res.destroy(); // generated in full, but the connection dies before the response is sent
      return;
    }
    record.completed = true;
    const usage = { input_tokens: record.inputTokensBilled, output_tokens: record.outputTokensBilled };
    if (stream) {
      res.write(`event: message_delta\ndata: ${JSON.stringify({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage })}\n\n`);
      res.write(`event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}\n\n`);
      res.end();
    } else {
      send(res, 200, { id, type: "message", model: options.name, content: [{ type: "text", text: words.join(" ") }], stop_reason: "end_turn", usage });
    }
  }
  return { server, records };
}
