// Starts the gateway: connects to Redis, builds each piece from the config, then listens.
import { createClient } from "redis";
import { lookupKey } from "./auth.ts";
import { Breakers } from "./breaker.ts";
import { Budgets, CheckThenCharge } from "./budget.ts";
import { ResponseCache } from "./cache.ts";
import { loadConfig } from "./config.ts";
import { LocalRateLimiter, RedisRateLimiter } from "./ratelimit.ts";
import { createGateway } from "./server.ts";

const config = loadConfig();
const redis = createClient({ url: config.redisUrl });
redis.on("error", (error) => console.error("redis:", error.message));
await redis.connect();

const server = createGateway({
  config,
  pingRedis: async () => void (await redis.ping()),
  lookupKey: (raw) => lookupKey(redis, raw),
  limiter: config.limiter === "local" ? new LocalRateLimiter() : new RedisRateLimiter(redis),
  breakers: new Breakers(config.breaker.failures, config.breaker.openMs),
  budgets: new Budgets(redis),
  checkThenCharge: new CheckThenCharge(redis),
  attempts: config.debug ? [] : undefined,
  cache: config.cache ? new ResponseCache(redis, config.cacheTtlMs) : undefined,
});
server.listen(config.port, () =>
  console.log(`gateway on :${config.port}`, JSON.stringify({ fallback: config.fallback, breaker: config.breakerEnabled, limiter: config.limiter, budget: config.budgetMode, cache: config.cache })),
);

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    server.close(() => void redis.close().then(() => process.exit(0)));
  });
}
