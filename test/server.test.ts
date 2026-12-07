import type { AddressInfo } from "node:net";
import { RedisContainer, type StartedRedisContainer } from "@testcontainers/redis";
import { createClient, type RedisClientType } from "redis";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createGateway } from "../src/server.ts";

let container: StartedRedisContainer;
let redis: RedisClientType;

beforeAll(async () => {
  container = await new RedisContainer("redis:8-alpine").start();
  redis = createClient({ url: container.getConnectionUrl() });
  await redis.connect();
});

afterAll(async () => {
  await redis?.close();
  await container?.stop();
});

async function withGateway(pingRedis: () => Promise<void>, run: (base: string) => Promise<void>) {
  const server = createGateway({ pingRedis });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  try {
    await run(`http://127.0.0.1:${port}`);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

describe("health", () => {
  it("is live without checking anything", async () => {
    await withGateway(async () => {}, async (base) => {
      expect((await fetch(`${base}/healthz`)).status).toBe(200);
    });
  });

  it("is ready when Redis answers", async () => {
    await withGateway(async () => void (await redis.ping()), async (base) => {
      expect((await fetch(`${base}/readyz`)).status).toBe(200);
    });
  });

  it("is not ready when Redis doesn't", async () => {
    await withGateway(async () => { throw new Error("connection refused"); }, async (base) => {
      const res = await fetch(`${base}/readyz`);
      expect(res.status).toBe(503);
      expect(await res.json()).toMatchObject({ reason: "redis unreachable" });
    });
  });

  it("says the messages endpoint isn't built yet, and 404s anything else", async () => {
    await withGateway(async () => {}, async (base) => {
      expect((await fetch(`${base}/v1/messages`, { method: "POST" })).status).toBe(501);
      expect((await fetch(`${base}/nope`)).status).toBe(404);
    });
  });
});
