import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["test/fork/**/*.test.ts"],
    // One fork at a time, so the public RPC does not rate limit them.
    fileParallelism: false,
    testTimeout: 180_000,
    hookTimeout: 120_000,
  },
});
