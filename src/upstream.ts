// One attempt at one provider. The gateway always streams upstream, and assembles a whole response for
// clients that didn't ask to stream, so the first-token timeout means the same thing for every request.
//
// Timeouts, each its own timer:
//   first token: until the provider's first event
//   idle:        between events, once the first has arrived
//   attempt:     the whole attempt, but only until it commits (its first byte reaches a streaming client);
//                it exists to leave time for a fallback, and after the commit there is none
//   deadline:    the request's overall deadline, always
// When one fires, or the client goes away, the upstream request is aborted.
import { formatEvent, SseParser } from "./sse.ts";

export type Failure =
  /** The provider answered with an error status. 5xx and 429 are worth falling back from; 4xx aren't. */
  | { kind: "status"; status: number; retryable: boolean; message: string }
  | { kind: "connect"; message: string }
  | { kind: "timeout"; which: "first_token" | "idle" | "attempt" | "deadline" }
  /** The stream ended without finishing, or without reporting usage. */
  | { kind: "dropped" }
  | { kind: "client_gone" };

export interface Usage {
  input_tokens: number;
  output_tokens: number;
}

export type AttemptResult =
  | { ok: true; usage: Usage; text: string; committed: boolean }
  /** `received` is the text that arrived before the failure, for the ledger comparison. */
  | { ok: false; failure: Failure; committed: boolean; received: string };

export interface AttemptOptions {
  url: string;
  body: Record<string, unknown>;
  headers: Record<string, string>;
  firstTokenMs: number;
  idleMs: number;
  attemptMs: number;
  /** Epoch milliseconds. */
  deadlineAt: number;
  clientGone: AbortSignal;
  /**
   * For streaming clients: called with each event to forward, in wire format. The first call commits the
   * response: from then on there's no fallback, and the attempt limit no longer applies.
   */
  forward?: (raw: string) => void;
  /** Called once, when the provider's first event arrives and isn't an error: it's answering. */
  onFirstEvent?: () => void;
}

type Reason = Extract<Failure, { kind: "timeout" }>["which"] | "client_gone";

export async function attempt(options: AttemptOptions): Promise<AttemptResult> {
  const controller = new AbortController();
  let reason: Reason | null = null;
  let committed = false;
  let text = "";
  const timers = new Map<string, NodeJS.Timeout>();
  const stop = (why: Reason) => {
    if (reason) return;
    reason = why;
    controller.abort();
  };
  const arm = (name: Reason, ms: number) => {
    clearTimeout(timers.get(name));
    timers.set(name, setTimeout(() => stop(name), Math.max(0, ms)));
  };
  const disarm = (name: Reason) => clearTimeout(timers.get(name));
  const onClientGone = () => stop("client_gone");

  const failed = (failure: Failure): AttemptResult => ({ ok: false, failure, committed, received: text });
  const fromReason = (): AttemptResult =>
    reason === "client_gone" ? failed({ kind: "client_gone" }) : failed({ kind: "timeout", which: reason as Exclude<Reason, "client_gone"> });

  if (options.clientGone.aborted) return failed({ kind: "client_gone" });
  options.clientGone.addEventListener("abort", onClientGone);
  const left = () => options.deadlineAt - Date.now();
  arm("deadline", left());
  arm("attempt", Math.min(options.attemptMs, left()));
  arm("first_token", options.firstTokenMs);

  try {
    let res: Response;
    try {
      res = await fetch(options.url, {
        method: "POST",
        headers: { "content-type": "application/json", ...options.headers },
        body: JSON.stringify({ ...options.body, stream: true }),
        signal: controller.signal,
      });
    } catch (error) {
      return reason ? fromReason() : failed({ kind: "connect", message: String(error) });
    }
    if (!res.ok) {
      const message = await res.text().catch(() => "");
      return failed({ kind: "status", status: res.status, retryable: res.status >= 500 || res.status === 429, message });
    }

    const parser = new SseParser();
    const decoder = new TextDecoder();
    const reader = res.body!.getReader();
    let input = 0;
    let usage: Usage | null = null;
    let started = false;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        for (const event of parser.push(decoder.decode(value, { stream: true }))) {
          const first = !started;
          if (first) {
            started = true;
            disarm("first_token");
          }
          arm("idle", options.idleMs);
          const data = JSON.parse(event.data) as Record<string, any>;
          if (event.event === "message_start") input = data.message?.usage?.input_tokens ?? 0;
          else if (event.event === "content_block_delta") text += data.delta?.text ?? "";
          else if (event.event === "message_delta" && data.usage) usage = { input_tokens: input, ...data.usage };
          else if (event.event === "error") {
            // Before anything was generated it's like an error status; after, tokens may have been billed,
            // so it's settled as abandoned.
            if (!first) return failed({ kind: "dropped" });
            return failed({ kind: "status", status: 502, retryable: true, message: data.error?.message ?? "provider error" });
          }
          if (first) options.onFirstEvent?.();
          if (options.forward) {
            if (!committed) {
              committed = true;
              disarm("attempt"); // nothing left to fall back to
            }
            options.forward(formatEvent(event.event, event.data));
          }
          if (event.event === "message_stop") {
            return usage ? { ok: true, usage, text: text.trimEnd(), committed } : failed({ kind: "dropped" });
          }
        }
      }
      return failed({ kind: "dropped" });
    } catch {
      return reason ? fromReason() : failed({ kind: "dropped" });
    }
  } finally {
    for (const timer of timers.values()) clearTimeout(timer);
    options.clientGone.removeEventListener("abort", onClientGone);
    controller.abort(); // closes the upstream connection if anything is still open
  }
}
