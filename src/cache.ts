// A response cache for non-streamed requests, scoped to the API key, in Redis.
//
// Every successful non-streamed response is stored, keyed by a hash of the API key's id, the alias, the
// messages and the parameters, so one tenant's answer is never served to another. It's served in two
// cases:
//   a hit:      the request is deterministic (temperature 0, or `x-gateway-cache: on`), so a stored answer
//               is as good as a new one; it costs nothing against the budget
//   degraded:   every provider failed; a stored answer to the same request, even a sampled one, beats a
//               503 (marked `x-gateway-degraded: cached`)
// Streamed responses aren't cached (cut for time; a hit would have to be replayed as events).
//
// The cache is an optimisation, never a dependency: if Redis fails, a lookup is a miss and a store is
// skipped, and the request goes on.
import { createHash } from "node:crypto";
import type { Redis } from "./redis.ts";
import type { MessagesRequest } from "./request.ts";
import type { Usage } from "./upstream.ts";

export interface CachedResponse {
  text: string;
  usage: Usage;
  provider: string;
}

export function cacheKey(keyId: string, request: MessagesRequest): string {
  const digest = createHash("sha256")
    .update(JSON.stringify([request.model, request.max_tokens, request.temperature ?? null, request.messages]))
    .digest("hex");
  return `cache:${keyId}:${digest}`;
}

/** Whether a stored answer is as good as a new one. */
export function deterministic(request: MessagesRequest, header: string | undefined): boolean {
  return request.temperature === 0 || header === "on";
}

export class ResponseCache {
  private readonly redis: Redis;
  private readonly ttlMs: number;

  constructor(redis: Redis, ttlMs: number) {
    this.redis = redis;
    this.ttlMs = ttlMs;
  }

  async get(key: string): Promise<CachedResponse | null> {
    try {
      const stored = await this.redis.get(key);
      return stored ? (JSON.parse(stored) as CachedResponse) : null;
    } catch {
      return null;
    }
  }

  async set(key: string, value: CachedResponse): Promise<void> {
    try {
      await this.redis.set(key, JSON.stringify(value), { PX: this.ttlMs });
    } catch {
      // A failed store costs a future hit, nothing more.
    }
  }
}
