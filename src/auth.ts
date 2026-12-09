// API keys. Only a SHA-256 hash of each key is stored, and callers are looked up by that hash.
//
// A plain hash, not bcrypt: keys are 32 random bytes, so there's nothing to guess and no dictionary to
// slow down. A slow hash protects guessable secrets like passwords; here it would only add latency to
// every request.
import { createHash, randomBytes } from "node:crypto";
import type { Redis } from "./redis.ts";

export interface ApiKey {
  id: string;
  name: string;
  /** Requests a minute. */
  rpm: number;
  /** Tokens (input plus output) a UTC day. */
  dailyTokens: number;
}

export const KEY_PREFIX = "gw_";

export function hashKey(raw: string): string {
  return createHash("sha256").update(raw).digest("hex");
}

export function parseBearer(header: string | undefined): string | null {
  const match = /^Bearer\s+(\S+)$/i.exec(header ?? "");
  return match?.[1] ?? null;
}

/** Creates a key and returns it once; only its hash is stored. */
export async function createKey(redis: Redis, settings: Omit<ApiKey, "id">): Promise<{ raw: string; key: ApiKey }> {
  const raw = KEY_PREFIX + randomBytes(32).toString("base64url");
  const key: ApiKey = { id: `key_${randomBytes(6).toString("hex")}`, ...settings };
  await redis.hSet(`apikey:${hashKey(raw)}`, {
    id: key.id,
    name: key.name,
    rpm: String(key.rpm),
    dailyTokens: String(key.dailyTokens),
  });
  return { raw, key };
}

export async function lookupKey(redis: Redis, raw: string): Promise<ApiKey | null> {
  const stored = await redis.hGetAll(`apikey:${hashKey(raw)}`);
  if (!stored.id) return null;
  return { id: stored.id, name: stored.name ?? "", rpm: Number(stored.rpm), dailyTokens: Number(stored.dailyTokens) };
}
