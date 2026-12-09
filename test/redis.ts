// A real Redis for the tests, in Testcontainers, as in Week 2.
import { RedisContainer, type StartedRedisContainer } from "@testcontainers/redis";
import { createClient } from "redis";
import type { Redis } from "../src/redis.ts";

export async function startRedis(): Promise<{ url: string; connect: () => Promise<Redis>; stop: () => Promise<void> }> {
  const container: StartedRedisContainer = await new RedisContainer("redis:8-alpine").start();
  const clients: Redis[] = [];
  return {
    url: container.getConnectionUrl(),
    async connect() {
      const client = createClient({ url: container.getConnectionUrl() });
      await client.connect();
      clients.push(client);
      return client;
    },
    async stop() {
      await Promise.all(clients.map((c) => c.close()));
      await container.stop();
    },
  };
}
