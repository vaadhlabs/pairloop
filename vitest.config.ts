import { defineConfig } from "vitest/config";

export default defineConfig({
  test: { setupFiles: ["tests/setup.ts"], include: ["tests/**/*.test.ts"], testTimeout: 30000, maxWorkers: 2 },
});
