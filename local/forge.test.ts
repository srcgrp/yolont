import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

// Own config dir: the shared test sandbox gets an encrypted credentials.json from config.test.ts.
// Set before the imports below, which read it at module load.
process.env.ETHOS_CONFIG_DIR = mkdtempSync(join(tmpdir(), "ethos-forge-test-"));
process.env.ETHOS_NO_KEYCHAIN = "1"; // never touch the real keychain from tests
const { loadConfig } = await import("./config/config.js");
const { setSecret } = await import("./config/secrets.js");
const { forgeFor } = await import("./forge.js");

describe("forgeFor token binding", () => {
  const env = { CI_SERVER_URL: "https://git.corp.test", GITLAB_API_TOKEN: "glpat-corp", GITHUB_TOKEN: "ghp-x" };

  it("uses GITLAB_API_TOKEN only for CI_SERVER_URL's own host", () => {
    expect(forgeFor("git.corp.test", undefined, env).type).toBe("gitlab");
    // Another GitLab host must not receive the corp token.
    expect(() => forgeFor("gitlab.other.test", "gitlab", env)).toThrow(/No token for gitlab.other.test/);
  });

  it("uses GITHUB_TOKEN only for github.com, never for a host that merely has a /pull/ URL", () => {
    expect(forgeFor("github.com", "github", env).type).toBe("github");
    expect(() => forgeFor("evil.example", "github", env)).toThrow(/No token for evil.example/);
    expect(loadConfig().forges.find((f) => f.host === "evil.example")).toBeUndefined();
  });

  it("uses a GHE host's own secret and caches the detected type", () => {
    setSecret("forge:ghe.acme.test", "ghe-token");
    expect(forgeFor("ghe.acme.test", "github", env).type).toBe("github");
    expect(loadConfig().forges.find((f) => f.host === "ghe.acme.test")).toEqual({ host: "ghe.acme.test", type: "github" });
    expect(forgeFor("ghe.acme.test", undefined, env).type).toBe("github");
  });

  it("refuses an unknown host without a type hint", () => {
    expect(() => forgeFor("mystery.test", undefined, env)).toThrow(/Unknown git host/);
  });
});
