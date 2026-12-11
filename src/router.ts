// Routing a request through its alias's provider chain: one attempt per provider, in order, inside the
// request's deadline, with a budget reservation around each attempt and the breaker consulted first.
//
// Fall back on connection errors, 5xx, timeouts, a provider's 429, a dropped stream or an open breaker,
// and only while nothing has reached the client: after a streaming client's first byte, a failure ends
// the stream with an error event. Never fall back on a provider's 4xx: the request itself is wrong.
//
// Cache: a deterministic non-streamed request is answered from the cache when it can be, at no cost to
// the budget; every successful non-streamed response is stored; and when every provider fails, a stored
// answer to the same request is served as degraded before falling back to 503 (see cache.ts).
//
// Settlement per attempt: 0 for an error status or a failed connection (nothing was generated); the full
// reservation for a timeout, a drop or a client disconnect (the provider may have billed, and the gateway
// can't see how much); the reported usage on success.
import { randomUUID } from "node:crypto";
import type { ServerResponse } from "node:http";
import type { ApiKey } from "./auth.ts";
import type { Breakers } from "./breaker.ts";
import { type Budgets, type CheckThenCharge, type Refusal, secondsUntilReset } from "./budget.ts";
import { type CachedResponse, cacheKey, deterministic, type ResponseCache } from "./cache.ts";
import type { Config } from "./config.ts";
import type { MessagesRequest } from "./request.ts";
import { formatEvent } from "./sse.ts";
import { estimateInputTokens } from "./tokens.ts";
import { type AttemptResult, attempt, type Failure } from "./upstream.ts";

/** One attempt at one provider, as the gateway saw and charged it; kept only with debug endpoints on. */
export interface AttemptRecord {
  requestId: string;
  provider: string;
  outcome: string;
  /** What the budget was charged for this attempt. */
  charged: number;
  /** Tokens the provider reported (on success), or estimated from the text received before a failure. */
  seen: number;
  committed: boolean;
}

export interface RouterDeps {
  config: Config;
  breakers: Breakers;
  budgets: Budgets;
  checkThenCharge: CheckThenCharge;
  /** Every attempt, for the experiment's ledger comparison; only filled when debug endpoints are on. */
  attempts?: AttemptRecord[];
  /** Absent when the cache is switched off. */
  cache?: ResponseCache;
}

export interface RequestContext {
  requestId: string;
  scheduledAt: string;
  clientGone: AbortSignal;
  /** The client's `x-gateway-cache` header: "on" makes a request cacheable whatever its temperature. */
  cacheHeader?: string;
}

const RESERVATION_MARGIN_MS = 5000;
const BUSY_RETRY_SECONDS = 2;

function sendJson(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) {
  res.writeHead(status, { "content-type": "application/json", ...headers });
  res.end(JSON.stringify(body));
}

function errorBody(type: string, message: string) {
  return { type: "error", error: { type, message } };
}

function refuse(res: ServerResponse, reason: Refusal, firstFailed: boolean, headers: Record<string, string>) {
  const note = firstFailed ? "the first attempt failed, and " : "";
  if (reason === "too_large") {
    return sendJson(res, 400, errorBody("invalid_request_error", `${note}max_tokens plus the input is more than the whole daily budget`), headers);
  }
  const retry = reason === "exhausted" ? secondsUntilReset() : BUSY_RETRY_SECONDS;
  const type = reason === "exhausted" ? "budget_exhausted" : "budget_busy";
  const why = reason === "exhausted" ? "today's token budget is spent" : "the budget is held by requests in flight";
  return sendJson(res, 429, errorBody(type, `${note}${why}`), { ...headers, "retry-after": String(retry) });
}

/** A stored answer. It cost nothing this time, so its usage is zero, matching what the budget was charged. */
function sendCached(res: ServerResponse, ctx: RequestContext, request: MessagesRequest, cached: CachedResponse, headers: Record<string, string>) {
  return sendJson(res, 200, {
    id: `msg_${ctx.requestId}`,
    type: "message",
    model: request.model,
    content: [{ type: "text", text: cached.text }],
    stop_reason: "end_turn",
    usage: { input_tokens: 0, output_tokens: 0 },
  }, { "x-gateway-provider": cached.provider, ...headers });
}

/** Whether another provider might succeed where this attempt failed. */
function retryable(failure: Failure): boolean {
  if (failure.kind === "status") return failure.retryable;
  return failure.kind !== "client_gone";
}

function describe(failure: Failure): string {
  switch (failure.kind) {
    case "status": return `provider returned ${failure.status}`;
    case "connect": return "couldn't connect to the provider";
    case "timeout": return `timed out (${failure.which.replace("_", " ")})`;
    case "dropped": return "the provider's stream ended early";
    case "client_gone": return "the client disconnected";
  }
}

export async function route(deps: RouterDeps, key: ApiKey, request: MessagesRequest, ctx: RequestContext, res: ServerResponse): Promise<void> {
  const { config } = deps;
  const chain = config.aliases[request.model];
  if (!chain) {
    return sendJson(res, 400, errorBody("invalid_request_error", `unknown model alias ${request.model}; known: ${Object.keys(config.aliases).join(", ")}`));
  }
  const deadlineAt = Date.now() + config.timeouts.deadlineMs;
  const amount = estimateInputTokens(request.messages) + request.max_tokens;
  const providers = config.fallback ? chain : chain.slice(0, 1);
  let attempts = 0;
  let lastFailure: Failure | null = null;
  const cacheEntry = deps.cache && !request.stream ? cacheKey(key.id, request) : null;
  const cacheable = cacheEntry !== null && deterministic(request, ctx.cacheHeader);
  const cacheHeaders: Record<string, string> = cacheable ? { "x-gateway-cache": "miss" } : {};
  const headers = () => ({ "x-request-id": ctx.requestId, "x-gateway-attempts": String(attempts), ...cacheHeaders });

  if (cacheable) {
    const hit = await deps.cache!.get(cacheEntry);
    if (hit) return sendCached(res, ctx, request, hit, { ...headers(), "x-gateway-cache": "hit" });
  }

  for (const provider of providers) {
    if (Date.now() >= deadlineAt) break;
    const breaker = deps.breakers.for(provider);
    const ticket = config.breakerEnabled ? breaker.tryAcquire() : null;
    if (config.breakerEnabled && !ticket) continue; // open, or its probe is in flight

    // Budget: every attempt reserves its own input estimate plus max_tokens, so a request billed by two
    // providers can't pass the limit.
    let settle: (used: number) => Promise<unknown>;
    if (config.budgetMode === "reserve") {
      // The reservation id is the gateway's own, never the client's x-request-id: a client reusing an id
      // would otherwise settle against an already-settled reservation and get the call free.
      const reserved = await deps.budgets.reserve(key.id, key.dailyTokens, amount, config.timeouts.deadlineMs + RESERVATION_MARGIN_MS, randomUUID());
      if (!reserved.ok) {
        if (ticket) breaker.release(ticket);
        return refuse(res, reserved.reason, attempts > 0, headers());
      }
      settle = (used) => deps.budgets.settle(reserved.reservation, used);
    } else {
      // The switched-off version: check now, charge later. Concurrent requests all pass the check.
      if (!(await deps.checkThenCharge.check(key.id, key.dailyTokens, amount))) {
        if (ticket) breaker.release(ticket);
        return refuse(res, "exhausted", attempts > 0, headers());
      }
      settle = (used) => deps.checkThenCharge.charge(key.id, used);
    }

    attempts++;
    let opened = false;
    const result: AttemptResult = await attempt({
      url: config.providers[provider] ?? "",
      body: { model: provider, max_tokens: request.max_tokens, messages: request.messages, temperature: request.temperature },
      headers: { "x-request-id": `${ctx.requestId}`, "x-scheduled-at": ctx.scheduledAt },
      firstTokenMs: config.timeouts.firstTokenMs,
      idleMs: config.timeouts.idleMs,
      attemptMs: config.timeouts.attemptMs,
      deadlineAt,
      clientGone: ctx.clientGone,
      // A half-open probe is decided at the provider's first token: it's answering again. Waiting for the
      // end would hold the breaker half-open, with every request skipping a healthy provider, for as long
      // as one slow stream takes (14 seconds in a dry run). Its later outcome is then stale and ignored.
      onFirstEvent: ticket?.probe ? () => breaker.recordSuccess(ticket) : undefined,
      forward: request.stream
        ? (raw) => {
            if (!opened) {
              opened = true;
              res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", "x-gateway-provider": provider, ...headers() });
            }
            res.write(raw);
          }
        : undefined,
    });

    const log = (outcome: string, charged: number, seen: number) =>
      deps.attempts?.push({ requestId: ctx.requestId, provider, outcome, charged, seen, committed: result.committed });

    if (result.ok) {
      const used = result.usage.input_tokens + result.usage.output_tokens;
      await settle(used);
      log("ok", used, used);
      if (ticket) breaker.recordSuccess(ticket);
      if (request.stream) return void res.end();
      if (cacheEntry) await deps.cache!.set(cacheEntry, { text: result.text, usage: result.usage, provider });
      return sendJson(res, 200, {
        id: `msg_${ctx.requestId}`,
        type: "message",
        model: request.model,
        content: [{ type: "text", text: result.text }],
        stop_reason: "end_turn",
        usage: result.usage,
      }, { "x-gateway-provider": provider, ...headers() });
    }

    const failure = result.failure;
    lastFailure = failure;
    const nothingGenerated = failure.kind === "status" || failure.kind === "connect";
    const charged = nothingGenerated ? 0 : amount;
    await settle(charged);
    // What a "received plus input estimate" rule would have charged, kept beside the real charge.
    const seen = nothingGenerated ? 0 : estimateInputTokens(request.messages) + Math.ceil(result.received.length / 4);
    log(failure.kind === "timeout" ? `timeout_${failure.which}` : failure.kind === "status" ? `status_${failure.status}` : failure.kind, charged, seen);
    if (ticket) {
      if (failure.kind === "client_gone" || (failure.kind === "status" && !failure.retryable)) breaker.release(ticket);
      else breaker.recordFailure(ticket);
    }
    if (failure.kind === "client_gone") return void res.destroy();
    if (result.committed) {
      // The client already has part of this provider's answer: no fallback, end the stream cleanly.
      res.write(formatEvent("error", errorBody("upstream_error", describe(failure))));
      return void res.end();
    }
    if (!retryable(failure)) {
      return sendJson(res, failure.kind === "status" ? failure.status : 502, errorBody("upstream_error", describe(failure)), headers());
    }
  }

  // Every provider failed (or was skipped): an answer stored for this same request beats an error.
  if (cacheEntry) {
    const stored = await deps.cache!.get(cacheEntry);
    if (stored) return sendCached(res, ctx, request, stored, { ...headers(), "x-gateway-degraded": "cached" });
  }
  if (Date.now() >= deadlineAt || (lastFailure?.kind === "timeout" && lastFailure.which === "deadline")) {
    return sendJson(res, 504, errorBody("timeout", "the request ran out of time"), headers());
  }
  const why = lastFailure ? describe(lastFailure) : "every provider's circuit breaker is open";
  return sendJson(res, 503, errorBody("overloaded", `no provider could answer: ${why}`), { ...headers(), "retry-after": "1" });
}

export function newRequestId(): string {
  return randomUUID();
}
