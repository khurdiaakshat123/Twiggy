import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["test/**/*.test.ts"],
    testTimeout: 30_000,
    hookTimeout: 60_000,
    env: { GEMINI_API_KEY: "", SIM_SECONDS_PER_MINUTE: "2" },
  },
});
