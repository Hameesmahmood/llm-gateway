// Starts the gateway: connects to Redis, then listens.
import { createClient } from "redis";
import { loadConfig } from "./config.ts";
import { createGateway } from "./server.ts";

const config = loadConfig();
const redis = createClient({ url: config.redisUrl });
redis.on("error", (error) => console.error("redis:", error.message));
await redis.connect();

const server = createGateway({ pingRedis: async () => void (await redis.ping()) });
server.listen(config.port, () => console.log(`gateway listening on :${config.port}`));

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    server.close(() => void redis.close().then(() => process.exit(0)));
  });
}
