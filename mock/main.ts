// Runs one mock provider. Faults come from the environment, for example:
//   MOCK_NAME=primary MOCK_PORT=9101 MOCK_SEED=run1 MOCK_ERROR=0.05 MOCK_SLOW=0.05 node mock/main.ts
import { createMockProvider, type Faults } from "./provider.ts";

const env = process.env;
const share = (name: string) => Number(env[name] ?? 0);
const faults: Partial<Faults> = {
  error: share("MOCK_ERROR"),
  rateLimited: share("MOCK_RATE_LIMITED"),
  hang: share("MOCK_HANG"),
  dropAfterFirstChunk: share("MOCK_DROP"),
  slow: share("MOCK_SLOW"),
};
if (env.MOCK_OUTAGE_FROM_MS && env.MOCK_OUTAGE_TO_MS) {
  faults.outage = {
    fromMs: Number(env.MOCK_OUTAGE_FROM_MS),
    toMs: Number(env.MOCK_OUTAGE_TO_MS),
    mode: env.MOCK_OUTAGE_MODE === "hang" ? "hang" : "fast",
  };
}
const name = env.MOCK_NAME ?? "mock";
const { server } = createMockProvider({ name, seed: env.MOCK_SEED ?? "seed", faults, runStartMs: Number(env.MOCK_RUN_START_MS ?? Date.now()) });
const port = Number(env.MOCK_PORT ?? 9101);
server.listen(port, () => console.log(`mock provider ${name} on :${port}`, JSON.stringify(faults)));
