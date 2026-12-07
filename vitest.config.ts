import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // Testcontainers starts a real Redis; the first pull can be slow.
    hookTimeout: 120_000,
    testTimeout: 30_000,
  },
});
