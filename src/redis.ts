// The Redis client type and a helper that runs a Lua script by its SHA, loading it on first use.
import { createHash } from "node:crypto";
import type { createClient } from "redis";

// Exactly what createClient({ url }) returns (no modules, RESP3), rather than the widest generic form.
export type Redis = ReturnType<typeof createClient<{}, {}, {}, 3, {}>>;

/** Runs `script` with EVALSHA (just the hash on the wire), falling back to EVAL when Redis hasn't seen it. */
export async function runScript(redis: Redis, script: string, keys: string[], args: (string | number)[]): Promise<unknown> {
  const sha = createHash("sha1").update(script).digest("hex");
  const options = { keys, arguments: args.map(String) };
  try {
    return await redis.evalSha(sha, options);
  } catch (error) {
    if (!(error instanceof Error) || !error.message.startsWith("NOSCRIPT")) throw error;
    return await redis.eval(script, options);
  }
}

/** Lua's clock: Redis's own TIME in milliseconds, so every gateway instance uses the same clock. */
export const LUA_NOW_MS = "local _t = redis.call('TIME'); local now = tonumber(_t[1]) * 1000 + math.floor(tonumber(_t[2]) / 1000)";
