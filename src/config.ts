// Settings, from the environment with defaults for local runs. Every limit and experiment switch is
// here, so tests can shrink the timeouts and the experiment can run every mode with the same code.

export interface Timeouts {
  /** Until the first token from the provider. */
  firstTokenMs: number;
  /** Between chunks. */
  idleMs: number;
  /** One attempt, but only until the response commits (its first byte reaches the client). */
  attemptMs: number;
  /** The whole request, every attempt included. */
  deadlineMs: number;
}

export interface Config {
  port: number;
  redisUrl: string;
  /** Provider name to the base URL of its /v1/messages. */
  providers: Record<string, string>;
  /** Model alias to its chain of provider names, tried in order. */
  aliases: Record<string, string[]>;
  timeouts: Timeouts;
  breaker: { failures: number; openMs: number };
  /** The experiment switches. */
  fallback: boolean;
  breakerEnabled: boolean;
  limiter: "redis" | "local";
  budgetMode: "reserve" | "check-then-charge";
  /** The response cache: on unless switched off; entries live for `cacheTtlMs`. */
  cache: boolean;
  cacheTtlMs: number;
  /** Serve /debug/* (breaker transitions); off unless asked for. */
  debug: boolean;
}

function pairs(value: string | undefined, fallback: string): string[][] {
  return (value ?? fallback)
    .split(";")
    .map((p) => p.trim())
    .filter(Boolean)
    .map((p) => p.split("="));
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const num = (name: string, fallback: number) => Number(env[name] ?? fallback);
  return {
    port: num("PORT", 8787),
    redisUrl: env.REDIS_URL ?? "redis://localhost:6381",
    // PROVIDERS="primary=http://127.0.0.1:9101/v1/messages;secondary=http://127.0.0.1:9102/v1/messages"
    providers: Object.fromEntries(
      pairs(env.PROVIDERS, "primary=http://127.0.0.1:9101/v1/messages;secondary=http://127.0.0.1:9102/v1/messages"),
    ),
    // ALIASES="fast=primary,secondary"
    aliases: Object.fromEntries(
      pairs(env.ALIASES, "fast=primary,secondary").map(([alias, chain]) => [alias, (chain ?? "").split(",")]),
    ),
    timeouts: {
      firstTokenMs: num("TIMEOUT_FIRST_TOKEN_MS", 1000),
      idleMs: num("TIMEOUT_IDLE_MS", 2000),
      attemptMs: num("TIMEOUT_ATTEMPT_MS", 6000),
      deadlineMs: num("TIMEOUT_DEADLINE_MS", 15000),
    },
    breaker: { failures: num("BREAKER_FAILURES", 5), openMs: num("BREAKER_OPEN_MS", 5000) },
    fallback: env.FALLBACK !== "off",
    breakerEnabled: env.BREAKER !== "off",
    limiter: env.LIMITER === "local" ? "local" : "redis",
    budgetMode: env.BUDGET_MODE === "check-then-charge" ? "check-then-charge" : "reserve",
    cache: env.CACHE !== "off",
    cacheTtlMs: num("CACHE_TTL_MS", 3_600_000),
    debug: env.DEBUG_ENDPOINTS === "on",
  };
}
