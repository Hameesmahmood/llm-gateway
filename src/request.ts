// The public request: a subset of Anthropic's Messages API. Validated before anything else runs.
import type { Message } from "./tokens.ts";

export interface MessagesRequest {
  model: string;
  max_tokens: number;
  messages: Message[];
  temperature?: number;
  stream: boolean;
}

export const MAX_BODY_BYTES = 1_000_000;
export const MAX_OUTPUT_TOKENS = 8192;

export type Parsed = { ok: true; request: MessagesRequest } | { ok: false; error: string };

export function parseMessagesRequest(body: unknown): Parsed {
  if (typeof body !== "object" || body === null) return { ok: false, error: "the body must be a JSON object" };
  const b = body as Record<string, unknown>;
  if (typeof b.model !== "string" || !b.model) return { ok: false, error: "model must be a non-empty string" };
  if (!Number.isInteger(b.max_tokens) || (b.max_tokens as number) < 1 || (b.max_tokens as number) > MAX_OUTPUT_TOKENS) {
    return { ok: false, error: `max_tokens must be an integer from 1 to ${MAX_OUTPUT_TOKENS}` };
  }
  if (!Array.isArray(b.messages) || b.messages.length === 0) return { ok: false, error: "messages must be a non-empty array" };
  for (const m of b.messages as unknown[]) {
    const message = m as Record<string, unknown>;
    if ((message?.role !== "user" && message?.role !== "assistant") || typeof message.content !== "string") {
      return { ok: false, error: "each message needs a role of user or assistant and a string content" };
    }
  }
  if (b.temperature !== undefined && (typeof b.temperature !== "number" || b.temperature < 0 || b.temperature > 1)) {
    return { ok: false, error: "temperature must be a number from 0 to 1" };
  }
  if (b.stream !== undefined && typeof b.stream !== "boolean") return { ok: false, error: "stream must be true or false" };
  return {
    ok: true,
    request: {
      model: b.model,
      max_tokens: b.max_tokens as number,
      messages: b.messages as Message[],
      temperature: b.temperature as number | undefined,
      stream: b.stream === true,
    },
  };
}
