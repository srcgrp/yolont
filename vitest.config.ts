import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defineConfig } from "vitest/config";

// Tests must never read or write the real ~/.config/ethos or ~/.local/share/ethos.
const sandbox = mkdtempSync(join(tmpdir(), "ethos-test-"));

export default defineConfig({
  test: {
    environment: "node",
    include: ["tests/**/*.test.ts", "local/**/*.test.ts"],
    env: { ETHOS_CONFIG_DIR: join(sandbox, "config"), ETHOS_DATA_DIR: join(sandbox, "data") },
  },
});
