import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",
    include: ["tests/**/*.test.ts", "local/**/*.test.ts"],
    setupFiles: ["./vitest.setup.ts"],
  },
});
