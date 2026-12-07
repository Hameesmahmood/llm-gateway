// Settings, from the environment with defaults for local runs. Provider chains, limits and budgets
// arrive with the features that use them (see docs/IMPLEMENTATION_PLAN.md).

export interface Config {
  port: number;
  redisUrl: string;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  return {
    port: Number(env.PORT ?? 8787),
    redisUrl: env.REDIS_URL ?? "redis://localhost:6381",
  };
}
